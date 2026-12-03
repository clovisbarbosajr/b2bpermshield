# Varredura 02/12/2026 — 35 falhas confirmadas

## 1. [alta] src/pages/portal/Catalogo.tsx:502 (mesmo defeito em src/pages/portal/Carrinho.tsx:422 e src/pages/portal/ProdutoDetalhe.tsx:417)
O campo de quantidade aplica o mínimo a cada tecla, e o campo vazio vira o mínimo ou 1 na hora. O que o cliente digita é concatenado ao valor forçado. Reproduzido no navegador (Chrome headless, Supabase simulado) nas três telas.

**Cenário:** Produto com mínimo 10: selecionar tudo e digitar 25 resulta em 105. Apagar tudo e digitar 30 resulta em 1030. Com mínimo 1 no carrinho: apagar o campo e digitar 25 resulta em 125. Se o cliente não perceber, o pedido sai (ou o cartão é cobrado) com a quantidade errada.

## 2. [alta] src/pages/portal/Conta.tsx:204
'My Account > Add address' grava o número da casa em um campo separado (`enderecos.numero`), mas o Checkout (rótulo e campos), o PedidoDetalhe (linha 331), o PDF (generate-pdf/index.ts:287) e o endereço de entrega no send-email (linha ~1098) leem só logradouro e complemento. Nada fora do próprio Conta.tsx lê `numero`.

**Cenário:** Cliente cadastra Street='N Powerline Rd', Number='1800' e escolhe esse endereço no checkout -> o checkout, o pedido, o e-mail e o PDF saem como 'N Powerline Rd', sem o número, e a entrega fica sem endereço completo.

## 3. [alta] src/pages/admin/ProductEdit.tsx:755
O insert em lote de preços por cliente e de produtos relacionados (linhas 755 e 762) usa `id: undefined`. O postgrest-js 2.108.2 põe "id" em ?columns= e omite o valor no corpo, sem Prefer missing=default, então o banco recebe id NULL numa PK NOT NULL. O DELETE anterior já foi commitado. Confirmei a requisição gerada com um fetch falso; não testei no banco real.

**Cenário:** Produto com 1 preço especial ou 1 relacionado (ex.: vindo do import): o admin muda só o nome e clica em Save. O delete passa, o insert falha com 'null value in column id', os preços/relacionados somem do banco e o resto do save (price lists, variantes, privacidade) não roda. Também não dá para adicionar nenhum pela tela.

## 4. [alta] src/pages/admin/ProductEdit.tsx:515
O save sempre regrava estoque_total (e a quantidade das variantes, linha 856) com o valor carregado quando a ficha foi aberta. Pedido concluído e check-in de produção não mudam admin_rev, e a trava só confere o reservado. Estoque.tsx e InventoryAdjustment.tsx protegem contra isso; esta tela não.

**Cenário:** Admin abre o produto com estoque 100. O almoxarifado recebe produção (+50, vai a 150) ou conclui um pedido de 10. O admin corrige a descrição e salva: o estoque volta para 100, com 'Product saved'.

## 5. [alta] supabase/functions/send-email/index.ts:942
O gate anti-relay só libera role 'admin' (isPrivilegedCaller). Manager e warehouse acessam as telas de pedido e cliente (rota staff), mas os e-mails ao cliente disparados por eles levam 403. Só o diálogo Resend foi tratado na UI.

**Cenário:** Manager muda o status do pedido (OrderDetail.tsx:225 e :414) ou cria um pedido (OrderDetail.tsx:614): a tela diz sucesso, o send-email responde 403 'recipient must be your own account', o .catch(()=>{}) engole e o cliente não recebe e-mail nem fica linha no notification_log. Aprovar ou rejeitar cliente como manager também não envia o e-mail (a rejeição falha calada).

## 6. [alta] supabase/migrations/20260317043654_05c83a3b-5ceb-470e-b899-391478635437.sql:223
A policy "Clients can insert pedido_itens" só confere se o pedido é do cliente. Nenhuma policy ou gatilho posterior olha status, is_paid, payment_intent_id ou b2bwave_order_id antes de aceitar item novo.

**Cenário:** Cliente paga um pedido de US$100 e depois faz POST em /rest/v1/pedido_itens com esse pedido_id e mais US$1.000 em produto. Subtotal e total sobem, mas is_paid continua true e o depósito pode expedir sem cobrança. Em pedido concluído ou cancelado, o item reserva estoque que nunca é liberado pela transição de status. Em pedido importado do B2BWave, os gatilhos de preço e estoque são isentos e o cliente grava preco_unitario e subtotal arbitrários, que entram nos relatórios de produto.

## 7. [alta] supabase/migrations/20260826110000_preco_carimbo_e_guarda.sql:108
sync_upsert_precos é SECURITY DEFINER, não tem checagem de papel e só faz REVOKE FROM PUBLIC. No Supabase, os default privileges dão EXECUTE explícito a anon e authenticated, e esse REVOKE não o retira. Nenhuma migration revoga desses dois papéis.

**Cenário:** Alguém com a chave anon pública (ou um cadastro aberto) chama POST /rest/v1/rpc/sync_upsert_precos com produto_id, tabela_preco_id e preco 0.01. A tabela de preço é regravada e os próximos pedidos são cobrados a 0,01. Confirmar no banco, só leitura: has_function_privilege('anon','public.sync_upsert_precos(jsonb)','EXECUTE').

## 8. [alta] supabase/migrations/20260618195923_e8940982-1076-428e-9f96-37373501b88f.sql:17
_vault_upsert_secret é SECURITY DEFINER sem gate e só faz REVOKE FROM PUBLIC. Pela mesma causa dos default privileges, anon e authenticated tendem a manter EXECUTE.

**Cenário:** rpc/_vault_upsert_secret com _name='CRON_SECRET' e _value='x', chamada por anon ou cliente, sobrescreve ou cria segredo no Vault. O cron de ETA passa a enviar segredo errado e falha, e qualquer outro job que leia o Vault usa o valor do atacante. Confirmar com has_function_privilege no banco.

## 9. [alta] supabase/migrations/20260825180000_teto_notificacao.sql:112
bump_notify_counter(_chave) e envio_permitido só revogam de PUBLIC e não têm gate. bump_notify_counter sobrescreve o value de qualquer chave de sync_state. pausar_envios (linha 128) e set_suppress_order_notify / set_suppress_stock_notify deixam passar auth.uid() NULL, que inclui anon se ele tiver EXECUTE.

**Cenário:** anon chama rpc/bump_notify_counter com _chave='envio_pausado': o value vira {hora,n}, o campo 'on' some e a torneira geral reabre. Chamando rpc/envio_permitido com 'auth' 31 vezes, o teto da hora se esgota e reset de senha e magic link param de sair. rpc/pausar_envios(true) por anon cala todos os envios.

## 10. [media] src/pages/portal/Checkout.tsx:1296
O onChange das opções de pagamento só chama setPaymentId e não desliga payByCard. Depois de marcar 'Pay by Credit/Debit Card', clicar em outra opção (ex.: Net 30) não muda a tela, mas grava o paymentId por baixo. Reproduzido com Stripe e Supabase simulados.

**Cenário:** Marcar cartão, clicar em NET 30 (o rádio continua em cartão e o botão em PAY $20.00) e enviar: o cartão é cobrado via stripe-checkout e o pedido é gravado com payment_option_id = Net 30. Só dá para sair do cartão pelo rádio 'Other payment options'. Afeta lojas com Stripe ligado.

## 11. [media] src/pages/portal/Checkout.tsx:551
O campo de cartão do Stripe usa texto branco (#ffffff) sobre o fundo claro do portal (bg-background, rgb(246,247,249)).

**Cenário:** Com Stripe ligado no tema padrão, o cliente marca pagamento por cartão e digita o número, a validade e o CVC, mas os dígitos ficam praticamente invisíveis. Cor e fundo medidos no navegador com um Stripe simulado que aplica o mesmo estilo.

## 12. [media] src/pages/admin/OrderDetail.tsx:737
Em Create Order, trocar o cliente depois de adicionar itens não limpa nem reprecifica o rascunho (onValueChange só faz setSelectedClienteId).

**Cenário:** Escolher o cliente A (preço de tabela 50), adicionar produto e trocar para o cliente B (preço 65). A tela e o total continuam com 50. Ao criar, o gatilho do banco grava 65, e os e-mails/aviso de pedido novo saem com os itens a 50 (emailItems vem do rascunho). Confirmado por leitura de código; não criei pedido.

## 13. [media] src/pages/admin/OrderDetail.tsx:178
loadOrder() sobrescreve o form inteiro com o banco, e é chamado após adicionar item, remover item, alterar preço de linha ou erro em patchItem (linhas 478, 491, 512). Tudo digitado e não salvo é perdido sem aviso.

**Cenário:** Digitar Tracking number e data de entrega, alterar o preço de uma linha (grava no blur): os campos voltam ao valor antigo. O Save seguinte grava sem o rastreio e não notifica o cliente. Confirmado por leitura de código; não exercitado porque exige escrita.

## 14. [media] src/pages/admin/settings/ActivityLogs.tsx:195
O botão Clear limpa os campos, mas o setTimeout chama um fetchLogs da renderização antiga, que ainda tem os filtros antigos.

**Cenário:** Reproduzido na tela: 264 registros; Last 7 days + Search dá 0; Clear deixa os campos de data vazios e continua '0 record(s) found'. A trilha de auditoria parece vazia.

## 15. [media] src/pages/admin/reports/InventoryControl.tsx:89
O filtro Category compara categoria_id exato e não inclui subcategorias (Produtos e Pedidos usam descendantIds). O Export usa a mesma lista. O dropdown ainda tem 16 nomes repetidos sem o caminho da categoria-pai.

**Cenário:** Reproduzido na tela: Category = 'Accessories - FL' + Search mostra 'No products found', embora as subcategorias tenham mais de 100 produtos. O CSV sai vazio.

## 16. [media] src/pages/portal/Carrinho.tsx:429
O campo de quantidade é controlado e aplica o mínimo a cada tecla (`parseInt(...) || min` mais `Math.max(min, ...)` no CartContext.updateQuantity). O mesmo padrão está em Catalogo.tsx (`setQty`) e em ProdutoDetalhe.tsx (onChange da quantidade). Não dá para digitar um número cujo primeiro dígito seja menor que o mínimo, nem apagar o campo.

**Cenário:** Produto com mínimo 10: o cliente seleciona o '10' e digita 25. O '2' vira '10' na hora e o '5' é anexado, resultando em 105. Com mínimo 1: apaga o campo (volta '1'), digita 5 e fica 15. O pedido pode sair com quantidade muito maior que a desejada.

## 17. [media] src/pages/portal/Pedidos.tsx:288
O re-order limita a quantidade por `Math.max(disponivel, quantidade_minima)` sem isentar pré-venda, que o resto do portal aceita sem estoque. O mesmo ocorre em PedidoDetalhe.tsx:~230 (`Math.max(disponivel, 1)`). O corte é silencioso e o toast informa que o item foi adicionado.

**Cenário:** Produto em pre-order com estoque 0 e pedido anterior de 50 unidades: ao clicar em re-order ou 'ADD TO ORDER', o carrinho recebe 1 unidade (ou o mínimo), com toast de sucesso, e o cliente pode fechar o pedido com a quantidade errada.

## 18. [media] src/pages/admin/OrderDetail.tsx:518
patchItem, saveItemPrice (507) e handleDeleteItem (487) não conferem linhas afetadas. O warehouse só tem SELECT em pedido_itens (RLS), e a tela libera os campos para ele.

**Cenário:** Warehouse preenche 'Quantity shipped' = 10 ou marca Backorder: a tela mostra o valor, o banco não muda e não há erro. Ao mudar preço ou remover item ele vê 'Price updated' / 'Item removed' sem nada gravado.

## 19. [media] src/pages/admin/OrderDetail.tsx:368
A tela não checa permissão (edit_orders / change_order_status). O warehouse tem edit_orders=false, mas a policy 'Warehouse update pedidos' não restringe colunas e não achei trava de coluna em pedidos.

**Cenário:** Usuário warehouse abre um pedido, marca 'Is paid?' ou troca/zera o frete e clica em Save: grava, e o total muda.

## 20. [media] src/pages/admin/CustomerEdit.tsx:1256
Na aprovação, o upsert em user_roles só é permitido a admin pela RLS, mas o botão aparece para manager (edit_customers). O erro faz return antes do e-mail e da notificação de aprovação.

**Cenário:** Manager aprova um cliente pendente: a ficha vira 'ativo', aparece 'the access role failed — the customer still cannot log in' e o cliente não recebe o aviso de aprovação. O botão some, porque o status já não é pendente.

## 21. [media] supabase/migrations/20260826030000_cupom_consumo_atomico.sql:213
O imposto (e o desconto do cupom) é recalculado com a taxa e o cupom atuais em qualquer UPDATE de pedido do app. Só o frete tem guarda de mudança. As telas Orders e OrderDetail disparam isso ao mudar status, pago ou tracking.

**Cenário:** Pedido de $1000 com 7% (total $1070). O admin muda a taxa para 8% e depois marca o pedido antigo como pago ou adiciona tracking: o total vira $1080.

## 22. [media] src/pages/admin/OrderDetail.tsx:613
Na criação de pedido pelo admin, trocar o cliente depois de adicionar itens mantém os preços do cliente anterior. O banco recalcula o preço no insert, mas a tela e os e-mails de pedido novo usam os itens do rascunho (o send-email usa body.items).

**Cenário:** Escolhe cliente A (preço $80), adiciona o item, troca para cliente B (preço $100) e cria: o banco grava $100, a tela mostrava $80 e o e-mail a B lista $80.

## 23. [media] supabase/functions/send-email/index.ts:1285
No reenvio com toOverride, a checagem de posse do PDF (linhas 1030-1062) só aceita o dono, a conta dele ou endereços de staff. O endereço avulso escolhido pelo admin fica fora e o e-mail sai sem anexo, com resposta de sucesso.

**Cenário:** Admin usa Resend > To email = contador@inwise.com: o e-mail chega sem o PDF do pedido e a tela mostra 'Order confirmation re-sent.'. O motivo aparece só no console da função.

## 24. [media] supabase/functions/send-email/index.ts:1178
Em new_order_admin e new_registration_admin (linha 1340), body.adminEmail vem do cliente e tem prioridade sobre email_contato quando email_new_orders ou email_new_customer está vazio. Esses tipos só exigem login e não passam pelo gate final de destinatário.

**Cenário:** Com email_new_customer vazio, uma conta recém-criada envia {type:'new_registration_admin', adminEmail:'vitima@x.com', empresa:'texto de golpe'} e a vítima recebe e-mail do domínio da empresa. Com email_new_orders vazio, new_order_admin com o id de um pedido recente ainda aceita HTML cru (items[].quantidade, order.numero no template customizado). Depende dessas configurações estarem vazias.

## 25. [media] supabase/functions/send-email/index.ts:525
clientes.nome entra sem esc() no HTML de password_reset (e no magic link, linha 513). O nome é escolhido por quem se auto-cadastra.

**Cenário:** Atacante faz signUp com o e-mail da vítima e chama register-customer com nome='<a href="https://golpe">Confirme sua conta</a>' (até 200 caracteres). Depois chama password_reset anônimo para esse e-mail: a vítima recebe um e-mail legítimo da empresa com o link do atacante.

## 26. [media] supabase/functions/send-email/index.ts:1285
Os itens (nome, quantidade, preço, subtotal) do e-mail e do PDF de pedido vêm do body, sem conferência com pedido_itens (o builder só lê o banco se items vier vazio, linha 1111). Os totais vêm do banco.

**Cenário:** Cliente logado chama new_order_admin com o id do próprio pedido recente e items com preço ou quantidade alterados: o admin recebe a confirmação e o PDF oficiais com linhas falsas, divergentes do pedido gravado.

## 27. [media] supabase/functions/send-email/index.ts:79
O PDF usa fontes padrão Helvetica (WinAnsi) e não filtra caracteres fora desse conjunto; o pdf-lib lança erro. Em send-email o catch (linha 1140) envia o e-mail sem anexo; em generate-pdf/index.ts:50 o preview retorna 500.

**Cenário:** Pedido com comentário contendo emoji, ou produto com '″' ou '≥' no nome: confirmação ao cliente e ao admin sai sem PDF sem avisar ninguém, e o botão de PDF do admin dá erro.

## 28. [media] supabase/migrations/20260826030000_cupom_consumo_atomico.sql:213
fn_pedido_total_appside recalcula sales_tax e total em qualquer UPDATE de pedido nativo, usando o grupo de imposto e a alíquota atuais. O frete ganhou guarda contra recálculo no UPDATE, o imposto não.

**Cenário:** Pedido pago com imposto de 7% (total 107). O admin muda a alíquota ou o grupo de imposto do cliente e depois só marca o pedido como enviado ou salva o tracking. sales_tax e total do pedido já cobrado mudam, e ficam diferentes do valor pago no Stripe, nos relatórios e no PDF.

## 29. [baixa] src/pages/admin/ProductEdit.tsx:337
Os uploads usam o estado capturado antes do await: setForm({...form}) na imagem principal, setGalleryImages([...galleryImages]) na linha 339 e setFiles([...files]) na linha 354. O que for editado durante o upload é revertido.

**Cenário:** Escolher a imagem principal e, enquanto sobe, digitar o nome ou o preço: ao terminar o upload os campos voltam ao valor anterior, e o Save grava o antigo. Confirmado por leitura de código; não fiz upload.

## 30. [baixa] src/pages/admin/OrderDetail.tsx:559
A quantidade do rascunho em Create Order força 1 quando o campo fica vazio (Math.max(1, qty || 1)).

**Cenário:** Com qty = 1, apagar com Backspace (o campo volta a mostrar 1) e digitar 50: fica 150. O pedido pode ser criado com a quantidade errada. Confirmado por leitura de código.

## 31. [baixa] src/pages/admin/OrderDetail.tsx:504
Campo de preço vazio é gravado como $0 no blur (`parseFloat(x) || 0`), sem confirmação.

**Cenário:** O admin apaga o preço para redigitar e clica fora: o item é salvo a $0,00 e o total do pedido cai.

## 32. [baixa] src/pages/admin/Clientes.tsx:266
A exclusão de cliente não confere linhas afetadas, e o botão aparece para warehouse, que não tem DELETE em clientes.

**Cenário:** Warehouse clica no X e confirma: aparece 'Customer deleted' (mais o aviso de login mantido), mas o cliente continua no banco.

## 33. [baixa] src/pages/admin/CustomerEdit.tsx:800
A exclusão de endereço ignora o erro e o número de linhas afetadas e remove a linha da tela.

**Cenário:** Falha de rede ou usuário warehouse (sem DELETE): o endereço some da tela, continua no banco e segue disponível no checkout.

## 34. [baixa] supabase/functions/send-email/index.ts:1268
{{customerAddress}} (anunciado na tela como 'Delivery address') é montado só de customer.endereco/cidade/estado do body. Checkout (Checkout.tsx:1130 e :1156), criação e reenvio no admin mandam customer apenas com id, email, nome e empresa, e o endereço de entrega do pedido nunca é buscado para o corpo do e-mail. O mesmo vale para a linha 1193 e para o template fixo.

**Cenário:** Template de e-mail de pedido com {{customerAddress}}: em todo pedido real o campo sai vazio, enquanto o PDF anexo mostra o endereço e o botão de teste em Notifications (que manda a ficha completa) mostra preenchido.

## 35. [baixa] supabase/functions/send-email/index.ts:1460
Falhas silenciosas de links de acesso respondem {success:true} também para staff/service: linkError, cliente não ativo em request_magic_link e limite de 15 min (linhas 1402, 1463, 1513, 1524). company-member ainda trata qualquer HTTP 200 como mailOk (company-member/index.ts:260 e :296).

**Cenário:** Admin clica em enviar magic link para cliente pendente ou inativo, ou pela 4ª vez em 15 min: a tela confirma o envio e nada sai.

