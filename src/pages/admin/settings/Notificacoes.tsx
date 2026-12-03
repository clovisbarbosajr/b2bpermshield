import { useEffect, useState, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Card } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { PhoneInput, isCompletePhone } from '@/components/PhoneInput';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { RichTextEditor } from '@/components/RichTextEditor';
import { toast } from 'sonner';
import {
  Mail, MessageSquare, Phone, Loader2, Save, Send, Trash2, Plus, Bell, Pencil, X,
  Image as ImageIcon, Eye, RefreshCw,
} from 'lucide-react';

// Tabelas novas (ainda não nos types gerados) -> client sem tipo aqui.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = supabase as any;

const CHANNELS = [
  { id: 'email', label: 'Email', icon: Mail, provider: 'Resend', placeholder: 'INWISE <noreply@inwisepro.com>', field: 'from' },
  { id: 'sms', label: 'SMS', icon: MessageSquare, provider: 'Twilio', placeholder: '', field: 'from_number' },
  { id: 'whatsapp', label: 'WhatsApp', icon: Phone, provider: 'Twilio', placeholder: '', field: 'from_number' },
] as const;

const EVENT_LABELS: Record<string, string> = {
  new_order: 'New order',
  order_status: 'Order status change',
  new_customer: 'New customer / registration',
  account_approved: 'Customer account approved',
  low_stock: 'Low stock',
};

type Channel = { id: string; enabled: boolean; config: any };
type EventRow = {
  id: string; enabled: boolean; channels: string[]; notify_admin: boolean;
  notify_customer: boolean; template_email: string; template_sms: string;
  template_whatsapp: string; extra: any;
};
type Recipient = {
  id: string; label: string; email: string | null; phone: string | null;
  whatsapp: string | null; active: boolean;
};

// Emojis comuns pra inserir nos templates (barra de atalho).
const EMOJIS = ['✅', '✔️', '🎉', '📦', '🚚', '🛒', '💰', '⚠️', '❌', '👍', '📩', '⭐', '🔔', '⏳'];

// ─── Order Confirmation Email — variáveis disponíveis ────────────────────────
const EMAIL_ORDER_VARIABLES = [
  { var: '{{companyName}}',     desc: 'Your company name' },
  { var: '{{companyAddress}}',  desc: 'Your company address' },
  { var: '{{companyEmail}}',    desc: 'Your company email' },
  { var: '{{orderNumber}}',     desc: 'Order number' },
  { var: '{{orderDate}}',       desc: 'Order date' },
  { var: '{{poNumber}}',        desc: 'PO Number' },
  { var: '{{deliveryDate}}',    desc: 'Requested delivery date' },
  { var: '{{customerCompany}}', desc: 'Customer company name' },
  { var: '{{customerName}}',    desc: 'Customer display name (company, falls back to contact)' },
  { var: '{{customerContact}}', desc: 'Customer contact person' },
  { var: '{{customerEmail}}',   desc: 'Customer email' },
  { var: '{{customerAddress}}', desc: 'Delivery address' },
  { var: '{{itemsTable}}',      desc: 'HTML table of order items (auto-generated)' },
  { var: '{{subtotal}}',        desc: 'Order subtotal' },
  { var: '{{discount}}',        desc: 'Discount amount' },
  { var: '{{shippingCosts}}',   desc: 'Shipping costs' },
  { var: '{{salesTax}}',        desc: 'Sales tax' },
  { var: '{{grossTotal}}',      desc: 'Gross total' },
  { var: '{{notes}}',           desc: 'Order notes / comments' },
];

const DEFAULT_ORDER_EMAIL_TEMPLATE = `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333;">
  <h2 style="color: #1a3a6b;">Order Confirmation — #{{orderNumber}}</h2>
  <p>Dear {{customerName}},</p>
  <p>Thank you for your order! Below are your order details:</p>

  <table style="width:100%; border-collapse: collapse; margin: 16px 0;">
    <tr><td style="padding: 4px 8px; font-weight: bold;">Order #:</td><td style="padding: 4px 8px;">{{orderNumber}}</td></tr>
    <tr><td style="padding: 4px 8px; font-weight: bold;">Order Date:</td><td style="padding: 4px 8px;">{{orderDate}}</td></tr>
    <tr><td style="padding: 4px 8px; font-weight: bold;">PO Number:</td><td style="padding: 4px 8px;">{{poNumber}}</td></tr>
    <tr><td style="padding: 4px 8px; font-weight: bold;">Delivery Date:</td><td style="padding: 4px 8px;">{{deliveryDate}}</td></tr>
  </table>

  <h3>Items Ordered</h3>
  {{itemsTable}}

  <table style="width:100%; border-collapse: collapse; margin-top: 16px;">
    <tr><td style="padding: 4px 8px; text-align: right; font-weight: bold;">Subtotal:</td><td style="padding: 4px 8px; text-align: right; width: 120px;">{{subtotal}}</td></tr>
    <tr><td style="padding: 4px 8px; text-align: right; font-weight: bold;">Discount:</td><td style="padding: 4px 8px; text-align: right;">{{discount}}</td></tr>
    <tr><td style="padding: 4px 8px; text-align: right; font-weight: bold;">Shipping:</td><td style="padding: 4px 8px; text-align: right;">{{shippingCosts}}</td></tr>
    <tr><td style="padding: 4px 8px; text-align: right; font-weight: bold;">Sales Tax:</td><td style="padding: 4px 8px; text-align: right;">{{salesTax}}</td></tr>
    <tr style="border-top: 2px solid #333;"><td style="padding: 8px; text-align: right; font-weight: bold; font-size: 1.1em;">Gross Total:</td><td style="padding: 8px; text-align: right; font-weight: bold; font-size: 1.1em;">{{grossTotal}}</td></tr>
  </table>

  <p style="margin-top: 24px; color: #555;">{{notes}}</p>

  <hr style="margin: 24px 0; border: none; border-top: 1px solid #eee;" />
  <p style="font-size: 12px; color: #888;">{{companyName}} | {{companyAddress}} | {{companyEmail}}</p>
</div>`;

// ─── Order PDF — variáveis disponíveis ────────────────────────────────────────
const PDF_VARIABLES = [
  { var: '{{orderNumber}}',     desc: 'Order number' },
  { var: '{{orderDate}}',       desc: 'Order date' },
  { var: '{{poNumber}}',        desc: 'PO Number' },
  { var: '{{deliveryDate}}',    desc: 'Requested delivery date' },
  { var: '{{customerName}}',    desc: 'Customer company name' },
  { var: '{{customerEmail}}',   desc: 'Customer email' },
  { var: '{{customerAddress}}', desc: 'Delivery address' },
  { var: '{{companyName}}',     desc: 'Your company name' },
  { var: '{{companyAddress}}',  desc: 'Your company address' },
  { var: '{{companyEmail}}',    desc: 'Your company email' },
  { var: '{{itemsRows}}',       desc: 'HTML table rows for items (auto-generated)' },
  { var: '{{subtotal}}',        desc: 'Order subtotal' },
  { var: '{{discount}}',        desc: 'Discount amount' },
  { var: '{{tax}}',             desc: 'Sales tax' },
  { var: '{{grossTotal}}',      desc: 'Gross total' },
  { var: '{{notes}}',           desc: 'Order notes / comments' },
];

// ─── Templates de email por TIPO (tabela email_templates; send-email usa
// quando corpo estiver preenchido, senão cai no template fixo do código).
// As vars de exemplo alimentam o Preview.
const EMAIL_TYPE_DEFS: Array<{ tipo: string; label: string; vars: Array<{ v: string; d: string }>; sample: Record<string, string> }> = [
  {
    tipo: 'new_order_admin', label: 'New order (sent to ADMIN)',
    vars: [
      { v: '{{orderNumber}}', d: 'Order number' }, { v: '{{customerCompany}}', d: 'Customer company' },
      { v: '{{customerName}}', d: 'Customer display name (company first)' }, { v: '{{customerContact}}', d: 'Customer contact person' }, { v: '{{customerEmail}}', d: 'Customer email' },
      { v: '{{grossTotal}}', d: 'Gross total' }, { v: '{{subtotal}}', d: 'Subtotal' },
      { v: '{{itemsTable}}', d: 'Items table (auto)' }, { v: '{{notes}}', d: 'Order notes' },
      { v: '{{companyName}}', d: 'Your company' },
    ],
    sample: {
      orderNumber: '2611', customerCompany: 'TRD Floor Supplies', customerName: 'TRD Floor Supplies', customerContact: 'Account manager',
      customerEmail: 'sales@trdfloorsupplies.com', grossTotal: '$396.02', subtotal: '$359.45',
      itemsTable: '<table style="width:100%;border-collapse:collapse;"><tr style="background:#f5f5f5;"><th style="padding:6px 8px;text-align:left;">SKU</th><th style="padding:6px 8px;text-align:left;">Product</th><th style="padding:6px 8px;text-align:right;">Total</th></tr><tr><td style="padding:4px 8px;">72 Black Rolls - Crate</td><td style="padding:4px 8px;">Moisture Barrier 6mil</td><td style="padding:4px 8px;text-align:right;">$91.00</td></tr></table>',
      notes: 'Deliver to dock B.', companyName: 'Zap Supplies, LLC',
    },
  },
  {
    tipo: 'order_status_change', label: 'Order status update (sent to customer)',
    vars: [
      { v: '{{orderNumber}}', d: 'Order number' }, { v: '{{newStatus}}', d: 'New status' },
      { v: '{{customerName}}', d: 'Customer display name (company first)' }, { v: '{{customerContact}}', d: 'Customer contact person' }, { v: '{{companyName}}', d: 'Your company' },
    ],
    sample: { orderNumber: '2611', newStatus: 'Shipped', customerName: 'TRD Floor Supplies', customerContact: 'Account manager', companyName: 'Zap Supplies, LLC' },
  },
  {
    tipo: 'new_registration_admin', label: 'New customer registration (sent to ADMIN)',
    vars: [
      { v: '{{customerName}}', d: 'Customer name (contact person)' }, { v: '{{customerEmail}}', d: 'Customer email' },
      { v: '{{customerCompany}}', d: 'Customer company' }, { v: '{{companyName}}', d: 'Your company' },
    ],
    sample: { customerName: 'John Doe', customerEmail: 'john@company.com', customerCompany: 'Doe Flooring', companyName: 'Zap Supplies, LLC' },
  },
  {
    tipo: 'waiting_approval', label: 'Registration received (sent to customer)',
    vars: [
      { v: '{{customerEmail}}', d: 'Customer email (username)' }, { v: '{{companyName}}', d: 'Your company' },
      { v: '{{companyEmail}}', d: 'Your contact email' },
    ],
    sample: { customerEmail: 'john@company.com', companyName: 'Zap Supplies, LLC', companyEmail: 'jess@zapsupplies.com' },
  },
  {
    tipo: 'approval', label: 'Account approved (sent to customer)',
    vars: [
      { v: '{{customerName}}', d: 'Customer name (contact person)' }, { v: '{{customerEmail}}', d: 'Customer email' },
      { v: '{{loginUrl}}', d: 'Login link' }, { v: '{{companyName}}', d: 'Your company' },
    ],
    sample: { customerName: 'John Doe', customerEmail: 'john@company.com', loginUrl: 'https://example.com/customers-login', companyName: 'Zap Supplies, LLC' },
  },
  {
    tipo: 'rejection', label: 'Application rejected (sent to customer)',
    vars: [
      { v: '{{customerName}}', d: 'Customer name (contact person)' }, { v: '{{companyName}}', d: 'Your company' },
      { v: '{{companyEmail}}', d: 'Your contact email' },
    ],
    sample: { customerName: 'John Doe', companyName: 'Zap Supplies, LLC', companyEmail: 'jess@zapsupplies.com' },
  },
];

export default function Notificacoes() {
  const [loading, setLoading] = useState(true);
  // TORNEIRA GERAL (`sync_state.envio_pausado`). Cala TODOS os canais de uma
  // vez, e ate 26/ago so existia em SQL: o admin podia mexer em canal, testar e
  // nao receber nada, sem nada na tela explicando por que.
  const [envioPausado, setEnvioPausado] = useState<boolean | null>(null);
  const [pausando, setPausando] = useState(false);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [saving, setSaving] = useState(false);
  const [testTo, setTestTo] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem('notif_test_to') || '{}'); } catch { return {}; }
  });
  const setTest = (channel: string, val: string) =>
    setTestTo((prev) => {
      const next = { ...prev, [channel]: val };
      localStorage.setItem('notif_test_to', JSON.stringify(next));
      return next;
    });
  const [testRecipient, setTestRecipient] = useState<string>(() => localStorage.getItem('notif_test_email') || '');
  const [editing, setEditing] = useState<Set<string>>(new Set());
  const toggleEdit = (id: string, on: boolean) =>
    setEditing((prev) => { const n = new Set(prev); on ? n.add(id) : n.delete(id); return n; });

  // ── Aba Email: logo, template do email de pedido, template do PDF ──
  const [configId, setConfigId] = useState<string | null>(null);
  const [logoUrl, setLogoUrl] = useState('');
  const [logoPosition, setLogoPosition] = useState<'left' | 'center' | 'right'>('left');
  const [logoSaving, setLogoSaving] = useState(false);
  const [logoUploading, setLogoUploading] = useState(false);
  const [emailOrderTemplate, setEmailOrderTemplate] = useState('');
  const [emailOrderOriginal, setEmailOrderOriginal] = useState('');
  const [emailOrderSaving, setEmailOrderSaving] = useState(false);
  const [emailOrderPreviewHtml, setEmailOrderPreviewHtml] = useState('');
  const [emailOrderPreviewing, setEmailOrderPreviewing] = useState(false);
  const [showHtmlSource, setShowHtmlSource] = useState(false);

  // Templates por tipo (email_templates) — corpo vazio = usa o padrão do sistema
  const [typeTpls, setTypeTpls] = useState<Record<string, { id?: string; assunto: string; corpo: string }>>({});
  const [typeTplSaving, setTypeTplSaving] = useState<string | null>(null);
  const [typeTplPreview, setTypeTplPreview] = useState<{ tipo: string; html: string } | null>(null);
  // Leitura de `email_templates` que falha NAO pode virar "corpo vazio". Corpo
  // vazio significa "usa o padrao do sistema" na tela e no send-email, e o Save
  // sem `id` faz INSERT — criando uma segunda linha para o mesmo `tipo` (a
  // tabela nao tem unico em `tipo`) por cima de um template que existe e que
  // esta tela nao conseguiu ler. Falha FECHADO: bloqueia o Save.
  const [typeTplLoadError, setTypeTplLoadError] = useState<string | null>(null);
  const setTypeTpl = (tipo: string, patch: Partial<{ assunto: string; corpo: string }>) =>
    setTypeTpls((prev) => ({ ...prev, [tipo]: { ...(prev[tipo] ?? { assunto: '', corpo: '' }), ...patch } }));

  // Insere um emoji no template do evento (email/sms/whatsapp), na posição do cursor.
  const tplRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const insertEmoji = (evId: string, field: 'email' | 'sms' | 'whatsapp', emoji: string) => {
    const key = `${evId}:${field}`;
    const col = `template_${field}` as const;
    const ta = tplRefs.current[key];
    const cur = (events.find((e) => e.id === evId) as any)?.[col] ?? '';
    const pos = ta ? (ta.selectionStart ?? cur.length) : cur.length;
    const next = cur.slice(0, pos) + emoji + cur.slice(pos);
    setEvents(events.map((x) => (x.id === evId ? { ...x, [col]: next } : x)));
    requestAnimationFrame(() => { if (ta) { ta.focus(); ta.selectionStart = ta.selectionEnd = pos + emoji.length; } });
  };

  // Envolve o texto SELECIONADO do campo WhatsApp com a marcação do próprio app
  // (*negrito*, _itálico_, ~tachado~) — é o único "rich text" que o WhatsApp
  // entende; SMS não suporta formatação nenhuma, por isso não existe pro SMS.
  const wrapWhatsappSelection = (evId: string, marker: string) => {
    const key = `${evId}:whatsapp`;
    const ta = tplRefs.current[key];
    const cur = events.find((e) => e.id === evId)?.template_whatsapp ?? '';
    const start = ta?.selectionStart ?? cur.length;
    const end = ta?.selectionEnd ?? cur.length;
    const selected = cur.slice(start, end) || 'text';
    const next = cur.slice(0, start) + marker + selected + marker + cur.slice(end);
    setEvents(events.map((x) => (x.id === evId ? { ...x, template_whatsapp: next } : x)));
    requestAnimationFrame(() => {
      if (!ta) return;
      ta.focus();
      ta.selectionStart = start + marker.length;
      ta.selectionEnd = start + marker.length + selected.length;
    });
  };

  useEffect(() => { load(); }, []);

  async function load() {
    setLoading(true);
    const [c, e, r] = await Promise.all([
      sb.from('notification_channels').select('*').order('id'),
      sb.from('notification_events').select('*').order('id'),
      sb.from('notification_recipients').select('*').order('created_at'),
    ]);
    // Sem ler o `error`, falha de leitura ficava identica a "nao ha canal /
    // evento / destinatario configurado": a aba Channels renderizava vazia e
    // nada na tela dizia por que.
    const erroCarga = [c.error, e.error, r.error].find(Boolean);
    if (erroCarga) toast.error('Could not load the notification settings', { description: erroCarga.message });
    setChannels((c.data as Channel[]) ?? []);
    // O `error` e lido. Descarta-lo fazia a falha de leitura virar `false`, e a
    // faixa anunciava "Sending is active" com toda confianca — mentira
    // especifica, porque a torneira esta FECHADA desde 20260825180000. Uma
    // faixa criada para acabar com "testei e nao recebi, e nada explicava"
    // nao pode ser a proxima coisa a enganar.
    // Linha ausente (sem erro) = nunca foi pausado = liberado.
    const { data: pausa, error: pausaErr } = await sb.from('sync_state')
      .select('value').eq('key', 'envio_pausado').maybeSingle();
    setEnvioPausado(pausaErr ? null : (((pausa as any)?.value?.on ?? false) === true));
    setEvents((e.data as EventRow[]) ?? []);
    setRecipients((r.data as Recipient[]) ?? []);

    // O id vem SOZINHO (select que nunca falha). Cada grupo de colunas opcionais
    // vem em query separada e tolerante: se alguma coluna não existir / não
    // estiver no schema cache do PostgREST, um select combinado falharia POR
    // INTEIRO e perderia até o id (causa raiz do "Configuration not found").
    const idQ = await sb.from('configuracoes').select('id').limit(1).maybeSingle();
    setConfigId(idQ.data?.id ?? null);

    const tpl = await sb.from('configuracoes')
      .select('email_order_template').limit(1).maybeSingle();
    if (tpl.error) {
      console.error('[Notificacoes] template columns not readable:', tpl.error.message);
    } else {
      setEmailOrderTemplate(tpl.data?.email_order_template ?? '');
      setEmailOrderOriginal(tpl.data?.email_order_template ?? '');
    }

    const logo = await sb.from('configuracoes')
      .select('email_logo_url, email_logo_position').limit(1).maybeSingle();
    if (logo.error) {
      console.error('[Notificacoes] email_logo_url/position not readable yet:', logo.error.message);
    } else {
      setLogoUrl(logo.data?.email_logo_url ?? '');
      setLogoPosition((logo.data?.email_logo_position ?? 'left') as 'left' | 'center' | 'right');
    }

    // Templates por tipo (email_templates) — só os tipos que a aba edita.
    const tipos = EMAIL_TYPE_DEFS.map((d) => d.tipo);
    const { data: tplRows, error: tplErr } = await sb.from('email_templates').select('id, tipo, assunto, corpo').in('tipo', tipos);
    setTypeTplLoadError(tplErr ? tplErr.message : null);
    const byTipo: Record<string, { id?: string; assunto: string; corpo: string }> = {};
    for (const row of tplRows ?? []) byTipo[row.tipo] = { id: row.id, assunto: row.assunto ?? '', corpo: row.corpo ?? '' };
    setTypeTpls(byTipo);
    setLoading(false);
  }

  // Se o load falhou em pegar o id (ex.: schema cache), tenta de novo NA HORA
  // do save — o Save nunca deve morrer por estado velho da página.
  // Quem chama so faz `if (!id) return;` — a mensagem sai daqui, porque so aqui
  // se sabe se foi "nao existe configuracao" ou "nao consegui ler". Dizer
  // "Configuration not found" numa falha de leitura manda o admin criar o que ja
  // existe.
  async function ensureConfigId(): Promise<string | null> {
    if (configId) return configId;
    const { data, error } = await sb.from('configuracoes').select('id').limit(1).maybeSingle();
    if (error) { toast.error('Could not read the configuration', { description: error.message }); return null; }
    if (!data?.id) { toast.error('Configuration not found'); return null; }
    setConfigId(data.id);
    return data.id;
  }

  // MASTER SWITCH: liga/desliga o canal e PERSISTE na hora. O toggle de EMAIL também
  // controla os emails de pedido do send-email (flags configuracoes.email_on_*), pra
  // que desligar Email aqui pare TODO email — não só o notify-dispatch. Assim o
  // on/off é 100% pela interface, sem depender de deploy.
  async function toggleChannel(ch: Channel, enabled: boolean) {
    setChannels(channels.map((c) => (c.id === ch.id ? { ...c, enabled } : c)));
    const ops: Promise<any>[] = [
      sb.from('notification_channels').update({ enabled }).eq('id', ch.id),
    ];
    if (ch.id === 'email') {
      ops.push(sb.from('configuracoes').update({
        email_on_new_order: enabled,
        email_on_order_status: enabled,
        email_on_new_registration: enabled,
        email_on_approval: enabled,
        email_on_rejection: enabled,
      }).not('id', 'is', null));
    }
    const results = await Promise.all(ops);
    const err = results.find((r: any) => r?.error)?.error;
    const name = ch.id === 'email' ? 'Email' : ch.id.toUpperCase();
    toast[err ? 'error' : 'success'](err ? err.message : `${name} ${enabled ? 'enabled' : 'disabled'}`);
  }

  async function saveChannel(ch: Channel) {
    setSaving(true);
    const { error } = await sb.from('notification_channels')
      .update({ enabled: ch.enabled, config: ch.config }).eq('id', ch.id);
    setSaving(false);
    toast[error ? 'error' : 'success'](error ? error.message : `${ch.id} channel saved`);
  }

  async function sendTest(ch: Channel) {
    const channelId = ch.id;
    const to = (testTo[channelId] ?? '').trim();
    if (!to) { toast.error('Enter a test destination first.'); return; }
    if (channelId === 'email' && !to.includes('@')) { toast.error('Invalid email destination.'); return; }
    if (channelId !== 'email') {
      if (!isCompletePhone(to)) { toast.error('Incomplete destination number.'); return; }
      const from = ch.config?.from_number ?? '';
      if (from && from.replace(/\D/g, '') === to.replace(/\D/g, '')) {
        toast.error('The test destination cannot be the same as the sending number.'); return;
      }
    }
    const { data, error } = await sb.functions.invoke('notify-dispatch', {
      body: { event: 'new_order', test: { channel: channelId, to, message: 'Test notification ✅' } },
    });
    if (error || data?.error || data?.ok === false) {
      toast.error(`Failed: ${data?.error || error?.message || 'unknown error'}`);
    } else { toast.success('Test sent'); }
  }

  // Testa o email REAL de produção de cada evento — mesmo template/logo/PDF que
  // o cliente recebe (send-email), enviado pro destinatário de teste. Antes o
  // teste ia pelo notify-dispatch com o texto cru do evento (chegava "em branco"
  // pros eventos cujo email real vive no send-email).
  async function sendEventTest(ev: EventRow) {
    const to = testRecipient.trim();
    if (!to || !to.includes('@')) { toast.error('Enter a valid destination email.'); return; }

    const handleResp = (data: any, error: any, extra = '') => {
      // O motivo vem do servidor e pode ser vários (canal desligado, teto,
      // pedido retroativo). Colar "Enable the Email channel first" em todos
      // mandava o admin arrumar a coisa errada.
      if (data?.skipped) { toast.error(`Not sent — ${data.reason}`); return; }
      if (error || data?.error) { toast.error(`Failed: ${data?.error || error?.message || 'unknown error'}`); return; }
      toast.success(`Real "${EVENT_LABELS[ev.id] ?? ev.id}" email sent to ${to}${extra}`);
    };

    if (ev.id === 'new_order' || ev.id === 'order_status') {
      // Usa o pedido mais recente como dado real (igual ao Preview).
      // Pega o pedido mais recente que AINDA PODE notificar. O mais recente de
      // todos pode ser importado do B2BWave e estar marcado como
      // nao-notificavel — aí o teste era bloqueado e o admin ficava sem
      // conseguir testar o template, sem entender por quê.
      // Le o `error`: descartado, uma coluna que ainda nao existe (SQL nao
      // rodado) virava "No orders found" e mandava o admin criar pedido — o
      // mesmo diagnostico falso que este arquivo acabou de corrigir no toast.
      //
      // Ordena por `data_origem` com fallback: em pedido importado o
      // `created_at` e a data da IMPORTACAO, nao a da compra, entao ordenar por
      // ele traria um pedido velho que a barreira de idade barraria depois.
      const { data: pedido, error: pedErr } = await sb.from('pedidos').select('*, pedido_itens(*)')
        .eq('notificavel', true)
        .order('data_origem', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(1).maybeSingle();
      if (pedErr) { toast.error(`Could not load a sample order: ${pedErr.message}`); return; }
      if (!pedido) { toast.error('No notifiable orders found — place an order first.'); return; }
      // Este e um caminho de ENVIO. Sem o `error`, a leitura falhando mandava o
      // email real com nome/empresa/endereco em branco e o toast dizia
      // "Real email sent" — o admin aprovava um template olhando um email que
      // nao e o que o cliente recebe.
      const { data: cliente, error: cliErr } = await sb.from('clientes').select('*').eq('id', pedido.cliente_id).maybeSingle();
      if (cliErr) { toast.error(`Could not load the order's customer: ${cliErr.message}`); return; }
      const customer = { ...(cliente ?? {}), email: to };
      if (ev.id === 'new_order') {
        const items = (pedido.pedido_itens ?? []).map((it: any) => ({
          sku: it.sku ?? '', nome_produto: it.nome_produto, preco_unitario: it.preco_unitario,
          quantidade: it.quantidade, subtotal: it.subtotal,
        }));
        const { data, error } = await sb.functions.invoke('send-email', {
          body: { type: 'new_order_customer', order: pedido, customer, items },
        });
        handleResp(data, error, ' (with PDF attached)');
      } else {
        const { data, error } = await sb.functions.invoke('send-email', {
          body: { type: 'order_status_change', order: pedido, customer, newStatus: pedido.status },
        });
        handleResp(data, error);
      }
      return;
    }

    if (ev.id === 'account_approved' || ev.id === 'new_customer') {
      const type = ev.id === 'account_approved' ? 'approval' : 'waiting_approval';
      const { data, error } = await sb.functions.invoke('send-email', {
        body: { type, customerEmail: to, customerName: 'Test Customer', loginUrl: `${window.location.origin}/customers-login` },
      });
      handleResp(data, error);
      return;
    }

    // low_stock e demais: o caminho real é o texto do notify-dispatch mesmo.
    const { data, error } = await sb.functions.invoke('notify-dispatch', {
      body: { event: ev.id, test: { channel: 'email', to, message: ev.template_email || `Test of event ${EVENT_LABELS[ev.id] ?? ev.id}` } },
    });
    if (error || data?.error || data?.ok === false) {
      toast.error(`Failed: ${data?.error || error?.message || 'unknown error'}`);
    } else { toast.success(`Test of "${EVENT_LABELS[ev.id] ?? ev.id}" sent to ${to}`); }
  }

  async function saveEvent(ev: EventRow) {
    setSaving(true);
    const { error } = await sb.from('notification_events').update({
      enabled: ev.enabled, channels: ev.channels, notify_admin: ev.notify_admin,
      notify_customer: ev.notify_customer, template_email: ev.template_email,
      template_sms: ev.template_sms, template_whatsapp: ev.template_whatsapp, extra: ev.extra,
    }).eq('id', ev.id);
    setSaving(false);
    toast[error ? 'error' : 'success'](error ? error.message : `Event "${EVENT_LABELS[ev.id]}" saved`);
  }

  // ── Logo do cabeçalho do email ──
  const buildLogoHeaderHtml = () => {
    if (!logoUrl) return '';
    const justify = logoPosition === 'center' ? 'center' : logoPosition === 'right' ? 'flex-end' : 'flex-start';
    return `<div style="display:flex;justify-content:${justify};margin-bottom:16px;"><img src="${logoUrl}" alt="Logo" style="max-height:64px;max-width:280px;" /></div>`;
  };

  // Re-encoda a imagem via canvas pra um PNG 8-bit sRGB padrão. PNGs com perfil
  // ICC / entrelaçado / 16-bit / paleta saem com CORES ERRADAS no pdf-lib (que
  // ignora perfil de cor ao embutir). O canvas rasteriza no espaço sRGB e o
  // toBlob gera um PNG "normal" que o PDF renderiza fiel. Se falhar, usa o
  // arquivo original (email continua ok; só o PDF arriscaria variar).
  async function normalizeLogoPng(file: File): Promise<Blob> {
    try {
      const url = URL.createObjectURL(file);
      const img = new Image();
      await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = url; });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext('2d')!.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
      return blob ?? file;
    } catch {
      return file;
    }
  }

  async function handleLogoUpload(file: File) {
    setLogoUploading(true);
    const png = await normalizeLogoPng(file);
    const path = `settings/email-logo-${Date.now()}.png`;
    const { error } = await supabase.storage.from('product-images')
      .upload(path, png, { contentType: 'image/png' });
    if (error) { toast.error('Upload failed: ' + error.message); setLogoUploading(false); return; }
    const { data: { publicUrl } } = supabase.storage.from('product-images').getPublicUrl(path);
    setLogoUrl(publicUrl);
    setLogoUploading(false);
  }

  async function handleLogoSave() {
    const id = await ensureConfigId();
    if (!id) return;
    setLogoSaving(true);
    const { error } = await sb.from('configuracoes')
      .update({ email_logo_url: logoUrl || null, email_logo_position: logoPosition }).eq('id', id);
    toast[error ? 'error' : 'success'](error ? error.message : 'Logo saved');
    setLogoSaving(false);
  }

  const handleLogoRemove = () => setLogoUrl('');

  // ── Template do email de confirmação de pedido (cliente) ──
  async function handleEmailOrderSave() {
    const id = await ensureConfigId();
    if (!id) return;
    setEmailOrderSaving(true);
    const { error } = await sb.from('configuracoes')
      .update({ email_order_template: emailOrderTemplate || null }).eq('id', id);
    if (error) toast.error('Error saving: ' + error.message);
    else { setEmailOrderOriginal(emailOrderTemplate); toast.success('Email template saved'); }
    setEmailOrderSaving(false);
  }

  const handleEmailOrderReset = () => {
    if (!confirm('Reset to the system default email template?')) return;
    setEmailOrderTemplate('');
  };

  async function handleEmailOrderPreview() {
    setEmailOrderPreviewing(true);
    // Mesmo defeito que `sendEventTest` ja corrigiu acima: sem o `error`, uma
    // falha de leitura virava "No orders found" e mandava o admin criar pedido.
    const { data: pedido, error: pedErr } = await sb.from('pedidos').select('*, pedido_itens(*)')
      .order('created_at', { ascending: false }).order('created_at', { referencedTable: 'pedido_itens' }).limit(1).maybeSingle();
    if (pedErr) { toast.error(`Could not load an order to preview: ${pedErr.message}`); setEmailOrderPreviewing(false); return; }
    if (!pedido) { toast.error('No orders found to preview. Place a test order first.'); setEmailOrderPreviewing(false); return; }
    const { data: cliente } = await sb.from('clientes').select('*').eq('id', pedido.cliente_id).maybeSingle();
    const { data: cfg } = await sb.from('configuracoes').select('nome_empresa, endereco, email_contato').limit(1).maybeSingle();

    const tpl = emailOrderTemplate || DEFAULT_ORDER_EMAIL_TEMPLATE;
    const itemsRows = (pedido.pedido_itens ?? []).map((it: any) =>
      `<tr><td style="padding:4px 8px;border-bottom:1px solid #eee;">${it.sku ?? ''}</td><td style="padding:4px 8px;border-bottom:1px solid #eee;">${it.nome_produto}</td><td style="padding:4px 8px;border-bottom:1px solid #eee;text-align:right;">$${Number(it.preco_unitario).toFixed(2)}</td><td style="padding:4px 8px;border-bottom:1px solid #eee;text-align:right;">${it.quantidade}</td><td style="padding:4px 8px;border-bottom:1px solid #eee;text-align:right;">$${Number(it.subtotal).toFixed(2)}</td></tr>`
    ).join('');
    const itemsTable = `<table style="width:100%;border-collapse:collapse;"><thead><tr style="background:#f5f5f5;"><th style="padding:6px 8px;text-align:left;">SKU</th><th style="padding:6px 8px;text-align:left;">Product</th><th style="padding:6px 8px;text-align:right;">Price</th><th style="padding:6px 8px;text-align:right;">Qty</th><th style="padding:6px 8px;text-align:right;">Total</th></tr></thead><tbody>${itemsRows}</tbody></table>`;
    const fmt = (d: string) => d ? new Date(d).toLocaleDateString('en-US') : '-';
    // O envio real escapa estes campos; o preview nao escapava e roda dentro de um
    // iframe no proprio painel. `observacoes` e `po_number` sao texto LIVRE do
    // cliente — mesmo vetor que foi fechado no send-email.
    const esc = (v: any) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const vars: Record<string, string> = {
      companyName: cfg?.nome_empresa ?? '', companyAddress: cfg?.endereco ?? '', companyEmail: cfg?.email_contato ?? '',
      orderNumber: String(pedido.numero ?? ''), orderDate: fmt(pedido.created_at), poNumber: esc(pedido.po_number),
      // Entrega e DATA em UTC (o envio real roda no Deno, TZ=UTC): sem isto o
      // preview mostrava um dia a menos que o e-mail que o cliente recebe.
      deliveryDate: pedido.delivery_date ? new Date(pedido.delivery_date).toLocaleDateString('en-US', { timeZone: 'UTC' }) : '-',
      customerCompany: esc(cliente?.empresa),
      // MESMA regra do envio real (empresa primeiro). Sem isto o preview mostrava
      // "Dear John Doe" e o email chegava "Dear DOE FLOORING" — e {{customerContact}}
      // aparecia literal, porque o preview so troca as chaves que existem aqui.
      customerName: esc(cliente?.empresa || cliente?.nome || ''),
      customerContact: esc(cliente?.nome),
      customerEmail: esc(cliente?.email),
      customerAddress: esc([cliente?.endereco, cliente?.cidade, cliente?.estado].filter(Boolean).join(', ')),
      itemsTable, subtotal: `$${Number(pedido.subtotal ?? 0).toFixed(2)}`,
      discount: pedido.desconto ? `-$${Number(pedido.desconto).toFixed(2)}` : '$0.00',
      shippingCosts: pedido.shipping_costs ? `$${Number(pedido.shipping_costs).toFixed(2)}` : '$0.00',
      salesTax: pedido.sales_tax ? `$${Number(pedido.sales_tax).toFixed(2)}` : '$0.00',
      grossTotal: `$${Number(pedido.total ?? 0).toFixed(2)}`, notes: esc(pedido.observacoes),
    };
    const rendered = Object.entries(vars).reduce((html, [key, val]) => html.split(`{{${key}}}`).join(val), tpl);
    setEmailOrderPreviewHtml(buildLogoHeaderHtml() + rendered);
    setEmailOrderPreviewing(false);
  }

  // ── Template do PDF do pedido ──
  // ── Templates por tipo (email_templates) ──
  async function saveTypeTemplate(tipo: string, label: string) {
    if (typeTplLoadError) {
      toast.error('Not saving — the saved templates could not be read', {
        description: 'What is shown is not what the system is using; saving would create a duplicate. Reload the page first.',
      });
      return;
    }
    const t = typeTpls[tipo] ?? { assunto: '', corpo: '' };
    setTypeTplSaving(tipo);
    let error;
    if (t.id) {
      ({ error } = await sb.from('email_templates')
        .update({ assunto: t.assunto || '', corpo: t.corpo || '' }).eq('id', t.id));
    } else {
      const ins = await sb.from('email_templates')
        .insert({ nome: label, tipo, assunto: t.assunto || '', corpo: t.corpo || '', ativo: true })
        .select('id').single();
      error = ins.error;
      if (ins.data?.id) {
        setTypeTpls((prev) => ({ ...prev, [tipo]: { ...(prev[tipo] ?? { assunto: '', corpo: '' }), id: ins.data.id } }));
      }
    }
    toast[error ? 'error' : 'success'](error ? error.message : `"${label}" template saved`);
    setTypeTplSaving(null);
  }

  function previewTypeTemplate(def: (typeof EMAIL_TYPE_DEFS)[number]) {
    const t = typeTpls[def.tipo];
    if (!t?.corpo) { toast.error('Write the template first (empty = system default is used).'); return; }
    const rendered = Object.entries(def.sample).reduce((h, [k, v]) => h.split(`{{${k}}}`).join(v), t.corpo);
    setTypeTplPreview({ tipo: def.tipo, html: buildLogoHeaderHtml() + rendered });
  }

  async function addRecipient() {
    const { data, error } = await sb.from('notification_recipients')
      .insert({ label: 'New recipient', active: true }).select().single();
    if (error) return toast.error(error.message);
    setRecipients([...recipients, data as Recipient]);
  }
  async function saveRecipient(r: Recipient) {
    setSaving(true);
    const { error } = await sb.from('notification_recipients').update({
      label: r.label, email: r.email, phone: r.phone, whatsapp: r.whatsapp, active: r.active,
    }).eq('id', r.id);
    setSaving(false);
    toast[error ? 'error' : 'success'](error ? error.message : 'Recipient saved');
  }
  async function deleteRecipient(id: string) {
    const { error } = await sb.from('notification_recipients').delete().eq('id', id);
    if (error) return toast.error(error.message);
    setRecipients(recipients.filter((x) => x.id !== id));
  }

  if (loading) {
    return <div className="flex items-center justify-center min-h-[60vh]"><Loader2 className="w-6 h-6 animate-spin text-primary" /></div>;
  }

  const alternarPausa = async (pausar: boolean) => {
    setPausando(true);
    // Vai pela RPC, nao por UPDATE direto: e ela que confere o papel
    // (20260825180000:128) — admin logado, OU chamada com service key / editor
    // de SQL, onde `auth.uid()` e nulo.
    //
    // (Este comentario ja afirmou que "nem a service key abre". Era falso:
    //  20260826010000 DESISTIU dessa mudanca de proposito, porque ela trancaria
    //  o dono do lado de fora — ele acessa o banco pelo editor do Lovable, sem
    //  sessao. Comentario que promete protecao inexistente engana o proximo
    //  leitor pior do que a ausencia do comentario.)
    const { error } = await sb.rpc('pausar_envios', { _pausar: pausar });
    if (error) {
      toast.error(pausar ? 'Could not pause sending' : 'Could not resume sending', { description: error.message });
    } else {
      setEnvioPausado(pausar);
      toast.success(pausar ? 'All sending paused' : 'Sending resumed');
    }
    setPausando(false);
  };

  return (
    <div className="p-4 sm:p-6 max-w-4xl">
      <div className="flex items-center gap-3 mb-6">
        <Bell className="w-6 h-6 text-primary" />
        <div>
          <h1 className="text-2xl font-bold">Notifications</h1>
          <p className="text-sm text-muted-foreground">Configure channels, events, and recipients.</p>
        </div>
      </div>

      {/* TORNEIRA GERAL — fica ACIMA das abas de proposito: enquanto estiver
          pausado, nada do que esta abaixo tem efeito, e isso precisa ser a
          primeira coisa que se le nesta tela. */}
      {/* TRES estados, nao dois. Esconder a faixa quando a leitura falha
          repetiria o defeito que ela veio consertar: sistema mudo sem nada na
          tela dizendo por que. */}
      <div className={`mb-6 rounded-lg border p-4 ${
        envioPausado === null ? 'border-destructive/40 bg-destructive/10'
        : envioPausado ? 'border-amber-500/40 bg-amber-500/10'
        : 'border-border bg-muted/40'}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-semibold">
              {envioPausado === null ? "Could not read the master switch — state unknown"
                : envioPausado ? 'Sending is PAUSED — nothing goes out'
                : 'Sending is active'}
            </p>
            <p className="text-sm text-muted-foreground">
              {envioPausado === null
                ? 'Do not trust anything below until this is resolved: sending may be off without the settings showing it.'
                : envioPausado
                  ? 'This master switch overrides everything below: channels, events and recipients are ignored while it is on.'
                  : 'Emails and SMS can leave, subject to the per-hour limits and the settings below.'}
            </p>
          </div>
          <Button
            variant={envioPausado ? 'default' : 'outline'}
            disabled={pausando || envioPausado === null}
            onClick={() => alternarPausa(!envioPausado)}
          >
            {pausando ? 'Working…' : envioPausado === null ? 'Unavailable'
              : envioPausado ? 'Resume sending' : 'Pause all sending'}
          </Button>
        </div>
      </div>

      <Tabs defaultValue="channels">
        <TabsList className="mb-4">
          <TabsTrigger value="channels">Channels</TabsTrigger>
          <TabsTrigger value="events">Events</TabsTrigger>
          <TabsTrigger value="templates">Templates</TabsTrigger>
          <TabsTrigger value="email">Email</TabsTrigger>
          <TabsTrigger value="recipients">Recipients</TabsTrigger>
          <TabsTrigger value="tests">Tests</TabsTrigger>
        </TabsList>

        {/* CHANNELS */}
        <TabsContent value="channels" className="space-y-4">
          <p className="text-xs text-muted-foreground">
            The toggle is a master switch: turning a channel <strong>off</strong> pauses ALL sending on
            that channel (order emails, notifications, alerts) and is saved immediately. Turn it back on
            here when ready.
          </p>
          {CHANNELS.map((meta) => {
            const ch = channels.find((c) => c.id === meta.id);
            if (!ch) return null;
            const Icon = meta.icon;
            return (
              <Card key={meta.id} className="p-4">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-3">
                    <Icon className="w-5 h-5 text-primary" />
                    <div>
                      <div className="font-medium flex items-center gap-2">
                        {meta.label}
                        <Badge variant={ch.enabled ? 'default' : 'secondary'} className={ch.enabled ? 'bg-green-600 hover:bg-green-600' : ''}>
                          {ch.enabled ? 'ON' : 'OFF'}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">via {meta.provider}</p>
                    </div>
                  </div>
                  <Switch checked={ch.enabled} onCheckedChange={(v) => toggleChannel(ch, v)} />
                </div>
                <div className="space-y-2">
                  <Label className="text-xs">{meta.field === 'from' ? 'Sender' : 'From number'}</Label>
                  {!editing.has(ch.id) ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2">
                      <span className="text-sm truncate">{ch.config?.[meta.field] || <span className="text-muted-foreground italic">not set</span>}</span>
                      <Button size="sm" variant="ghost" className="gap-1.5 shrink-0" onClick={() => toggleEdit(ch.id, true)}>
                        <Pencil className="w-3.5 h-3.5" /> Edit
                      </Button>
                    </div>
                  ) : (
                    <>
                      {meta.field === 'from' ? (
                        <Input value={ch.config?.[meta.field] ?? ''} placeholder={meta.placeholder}
                          onChange={(e) => setChannels(channels.map((c) => c.id === ch.id ? { ...c, config: { ...c.config, [meta.field]: e.target.value } } : c))} />
                      ) : (
                        <PhoneInput value={ch.config?.from_number ?? ''}
                          onChange={(v) => setChannels(channels.map((c) => c.id === ch.id ? { ...c, config: { ...c.config, from_number: v } } : c))} />
                      )}
                      <div className="flex gap-2">
                        <Button size="sm" disabled={saving} className="gap-1.5" onClick={async () => { await saveChannel(ch); toggleEdit(ch.id, false); }}>
                          <Save className="w-3.5 h-3.5" /> Save
                        </Button>
                        <Button size="sm" variant="ghost" className="gap-1.5" onClick={() => { toggleEdit(ch.id, false); load(); }}>
                          <X className="w-3.5 h-3.5" /> Cancel
                        </Button>
                      </div>
                    </>
                  )}
                  <div className="pt-3 mt-2 border-t border-border space-y-2">
                    <Label className="text-xs">Test destination</Label>
                    {meta.id === 'email' ? (
                      <Input type="email" value={testTo[meta.id] ?? ''} placeholder="you@company.com" onChange={(e) => setTest(meta.id, e.target.value)} />
                    ) : (
                      <PhoneInput value={testTo[meta.id] ?? ''} onChange={(v) => setTest(meta.id, v)} />
                    )}
                    <Button size="sm" variant="outline" onClick={() => sendTest(ch)} className="gap-1.5">
                      <Send className="w-3.5 h-3.5" /> Send test
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })}
          <p className="text-xs text-muted-foreground">Secret keys (Resend / Twilio) live in the <strong>Edge Function secrets</strong>, not here.</p>
        </TabsContent>

        {/* TESTS — envia o e-mail de cada evento (via Resend) para um destino */}
        <TabsContent value="tests" className="space-y-4">
          <Card className="p-4">
            <Label className="text-xs">Recipient (for all tests)</Label>
            <Input type="email" className="mt-1 max-w-sm" placeholder="you@company.com" value={testRecipient}
              onChange={(e) => { setTestRecipient(e.target.value); localStorage.setItem('notif_test_email', e.target.value); }} />
            <p className="text-xs text-muted-foreground mt-1">
              All test emails go to this address. Order/status/approval/registration tests send the
              <strong> real production email</strong> (template, logo — and the PDF for orders), using the
              most recent order's data. Requires the Email channel ON.
            </p>
            {/* Este limite nao tem campo em tela nenhuma — a versao anterior desta
                nota mandava "raising the limit here", numa aba que nao tem o
                numero. Diz onde ele realmente esta. */}
            <p className="text-xs text-muted-foreground mt-2 border-t pt-2">
              <strong>Order age limit.</strong> Notifications are never sent for orders older than
              the limit (default 7 days) — this is what stops a re-sync from messaging customers
              about old orders. There is no field for it here: the value lives in
              <code className="mx-1">sync_state.order_notify_max_age_days</code> and is changed by
              SQL only. Orders <em>imported from B2BWave</em> have a separate 7-day limit fixed in
              the code, which decides whether an imported order is <em>born</em> notifiable —
              widening that takes a deploy, on purpose. Note the limits are not fully independent:
              once an order is marked notifiable it stays marked, so raising the SQL value also
              widens the window for imported orders that were already marked.
            </p>
          </Card>
          {events.map((ev) => (
            <Card key={ev.id} className="p-4 flex items-center justify-between gap-3">
              <div>
                <p className="font-medium">{EVENT_LABELS[ev.id] ?? ev.id}</p>
                <p className="text-xs text-muted-foreground">Sends this event's email template.</p>
              </div>
              <Button size="sm" variant="outline" className="gap-1.5 shrink-0" onClick={() => sendEventTest(ev)}>
                <Send className="w-3.5 h-3.5" /> Test
              </Button>
            </Card>
          ))}
        </TabsContent>

        {/* TEMPLATES — ÚNICO lugar pra escrever a mensagem de cada evento (email/SMS/WhatsApp).
            A aba Events cuida só de LIGAR o evento e escolher canais/quem recebe. */}
        <TabsContent value="templates" className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Write the SMS / WhatsApp message sent for each event. Email content moved to the
            dedicated <strong>Email</strong> tab. Available variables:&nbsp;
            <code className="text-xs">{'{order_numero} {status} {total} {date} {items} {customer_name} {customer_company} {customer_email} {customer_phone} {product_name} {quantity}'}</code>
          </p>
          {events.map((ev) => (
            <Card key={ev.id} className="p-4 space-y-3">
              <div className="flex items-center justify-between">
                <p className="font-medium">{EVENT_LABELS[ev.id] ?? ev.id}</p>
                <Button size="sm" disabled={saving} className="gap-1.5 shrink-0" onClick={() => saveEvent(ev)}>
                  <Save className="w-3.5 h-3.5" /> Save
                </Button>
              </div>
              {(['sms', 'whatsapp'] as const).map((field) => (
                <div key={field} className="space-y-1.5">
                  <Label className="text-xs capitalize">{field}</Label>
                  {field === 'whatsapp' && (
                    <div className="flex flex-wrap gap-1">
                      <button type="button" title="Bold (*text*)"
                        className="rounded border border-border px-2 py-0.5 text-xs font-bold hover:bg-muted transition-colors"
                        onClick={() => wrapWhatsappSelection(ev.id, '*')}>B</button>
                      <button type="button" title="Italic (_text_)"
                        className="rounded border border-border px-2 py-0.5 text-xs italic hover:bg-muted transition-colors"
                        onClick={() => wrapWhatsappSelection(ev.id, '_')}>I</button>
                      <button type="button" title="Strikethrough (~text~)"
                        className="rounded border border-border px-2 py-0.5 text-xs line-through hover:bg-muted transition-colors"
                        onClick={() => wrapWhatsappSelection(ev.id, '~')}>S</button>
                      <span className="text-[10px] text-muted-foreground self-center ml-1">
                        Select text first — WhatsApp's own markup, no size/color available.
                      </span>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-1">
                    {EMOJIS.map((em) => (
                      <button key={em} type="button" title="Insert emoji"
                        className="rounded border border-border px-1.5 py-0.5 text-sm hover:bg-muted transition-colors"
                        onClick={() => insertEmoji(ev.id, field, em)}>{em}</button>
                    ))}
                  </div>
                  <Textarea rows={3}
                    ref={(el) => { tplRefs.current[`${ev.id}:${field}`] = el; }}
                    value={(ev as any)[`template_${field}`] ?? ''}
                    placeholder={`${field.toUpperCase()} message for this event...`}
                    onChange={(e) => setEvents(events.map((x) => (x.id === ev.id ? { ...x, [`template_${field}`]: e.target.value } : x)))} />
                </div>
              ))}
            </Card>
          ))}
        </TabsContent>

        {/* EMAIL — logo, template do email de pedido (cliente), template do PDF,
            e os textos por-evento que antes ficavam na aba Templates. Consolidado
            aqui (2026-07-10): antes existia uma página separada (Email Templates,
            fora do menu) desconectada do envio real — ver docs/EMAIL-CONSOLIDACAO.md. */}
        <TabsContent value="email" className="space-y-4">
          {/* Logo */}
          <Card className="p-4 space-y-3">
            <p className="font-medium flex items-center gap-2"><ImageIcon className="w-4 h-4" /> Email Logo</p>
            <p className="text-xs text-muted-foreground">
              Appears at the top of the order confirmation email. Choose where it aligns.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              {logoUrl && (
                <img src={logoUrl} alt="Logo preview" className="h-14 max-w-[200px] rounded border border-border bg-white object-contain p-1" />
              )}
              <Input type="file" accept="image/*" className="max-w-xs" disabled={logoUploading}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) handleLogoUpload(f); }} />
              {logoUrl && (
                <Button variant="ghost" size="icon" className="text-destructive" onClick={handleLogoRemove} title="Remove logo">
                  <Trash2 className="h-4 w-4" />
                </Button>
              )}
              <Select value={logoPosition} onValueChange={(v) => setLogoPosition(v as 'left' | 'center' | 'right')}>
                <SelectTrigger className="w-[140px]"><SelectValue placeholder="Position" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="left">Left</SelectItem>
                  <SelectItem value="center">Center</SelectItem>
                  <SelectItem value="right">Right</SelectItem>
                </SelectContent>
              </Select>
              <Button size="sm" className="gap-1.5" onClick={handleLogoSave} disabled={logoSaving || logoUploading}>
                <Save className="w-3.5 h-3.5" /> {logoSaving ? 'Saving...' : 'Save Logo'}
              </Button>
            </div>
          </Card>

          {/* Order Confirmation Email (customer) */}
          <Card className="p-4 space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <p className="font-medium flex items-center gap-2"><Mail className="w-4 h-4" /> Order Confirmation Email (Customer)</p>
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" onClick={() => setShowHtmlSource((s) => !s)}>
                  {showHtmlSource ? 'Visual editor' : 'Edit HTML source'}
                </Button>
                <Button variant="outline" size="sm" className="gap-1.5" onClick={handleEmailOrderPreview} disabled={emailOrderPreviewing}>
                  <Eye className="w-3.5 h-3.5" /> {emailOrderPreviewing ? 'Loading...' : 'Preview'}
                </Button>
                <Button variant="outline" size="sm" className="gap-1.5 text-destructive" onClick={handleEmailOrderReset}>
                  <RefreshCw className="w-3.5 h-3.5" /> Reset to default
                </Button>
                <Button size="sm" className="gap-1.5" onClick={handleEmailOrderSave} disabled={emailOrderSaving}>
                  <Save className="w-3.5 h-3.5" /> {emailOrderSaving ? 'Saving...' : 'Save Template'}
                </Button>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              This is the email sent when a customer places an order. Leave blank to use the system
              default. Use <code>{'{{variable}}'}</code> placeholders below.
            </p>
            {showHtmlSource ? (
              <textarea
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono min-h-[360px]"
                value={emailOrderTemplate} onChange={(e) => setEmailOrderTemplate(e.target.value)} spellCheck={false}
                placeholder="Leave blank to use the system default template. Paste full HTML here to customize..."
              />
            ) : (
              <RichTextEditor value={emailOrderTemplate || DEFAULT_ORDER_EMAIL_TEMPLATE} onChange={setEmailOrderTemplate} minHeight={360} />
            )}
            {emailOrderTemplate !== emailOrderOriginal && (
              <p className="text-xs text-amber-600">Unsaved changes — click Save Template to apply.</p>
            )}
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none">Available variables</summary>
              <div className="grid gap-1 sm:grid-cols-2 mt-2">
                {EMAIL_ORDER_VARIABLES.map((v) => (
                  <div key={v.var} className="flex items-center gap-2">
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-primary">{v.var}</code>
                    <span>{v.desc}</span>
                  </div>
                ))}
              </div>
            </details>
            {emailOrderPreviewHtml && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium">Preview (most recent order)</p>
                  <Button variant="ghost" size="sm" onClick={() => setEmailOrderPreviewHtml('')}>Close</Button>
                </div>
                <iframe sandbox="" srcDoc={emailOrderPreviewHtml} className="w-full rounded border border-border bg-white" style={{ height: 500 }} title="Email Preview" />
              </div>
            )}
          </Card>

          {/* Todos os outros emails do sistema — editor rico + assunto + preview por tipo.
              Corpo vazio = send-email usa o template padrão fixo. A logo entra
              automaticamente no topo de todos (posição do card Logo acima). */}
          <div className="space-y-3">
            <p className="text-sm font-medium">All email templates</p>
            {typeTplLoadError && (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs">
                Could not read the saved templates ({typeTplLoadError}). What is shown below is
                <strong> not</strong> what the system is sending, and saving is blocked. Reload the page.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              Customize every email the system sends. Leave a body <strong>empty</strong> to keep the
              system default. The logo above is added automatically to all of them.
            </p>
            {EMAIL_TYPE_DEFS.map((def) => {
              const t = typeTpls[def.tipo] ?? { assunto: '', corpo: '' };
              return (
                <Card key={def.tipo} className="p-4 space-y-2">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="text-sm font-medium flex items-center gap-2">
                      {def.label}
                      {!t.corpo && !typeTplLoadError && <Badge variant="secondary" className="text-[10px]">using system default</Badge>}
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" variant="outline" className="gap-1.5" onClick={() => previewTypeTemplate(def)}>
                        <Eye className="w-3.5 h-3.5" /> Preview
                      </Button>
                      <Button size="sm" className="gap-1.5" disabled={typeTplSaving === def.tipo}
                        onClick={() => saveTypeTemplate(def.tipo, def.label)}>
                        <Save className="w-3.5 h-3.5" /> {typeTplSaving === def.tipo ? 'Saving...' : 'Save'}
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Subject (empty = default)</Label>
                    <Input value={t.assunto} placeholder="Email subject..."
                      onChange={(e) => setTypeTpl(def.tipo, { assunto: e.target.value })} />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Body (empty = system default)</Label>
                    <RichTextEditor value={t.corpo} onChange={(html) => setTypeTpl(def.tipo, { corpo: html })} minHeight={140} />
                  </div>
                  <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none">Available variables</summary>
                    <div className="grid gap-1 sm:grid-cols-2 mt-2">
                      {def.vars.map((v) => (
                        <div key={v.v} className="flex items-center gap-2">
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-primary">{v.v}</code>
                          <span>{v.d}</span>
                        </div>
                      ))}
                    </div>
                  </details>
                  {typeTplPreview?.tipo === def.tipo && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <p className="text-xs font-medium">Preview (sample data)</p>
                        <Button variant="ghost" size="sm" onClick={() => setTypeTplPreview(null)}>Close</Button>
                      </div>
                      <iframe sandbox="" srcDoc={typeTplPreview.html} className="w-full rounded border border-border bg-white" style={{ height: 380 }} title="Template Preview" />
                    </div>
                  )}
                </Card>
              );
            })}
          </div>

          {/* Low stock — o único evento cujo email real é o texto do notify-dispatch */}
          {events.filter((ev) => ev.id === 'low_stock').map((ev) => (
            <Card key={ev.id} className="p-4 space-y-1.5">
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium">{EVENT_LABELS[ev.id] ?? ev.id} (plain text)</div>
                <Button size="sm" variant="outline" disabled={saving} className="gap-1.5" onClick={() => saveEvent(ev)}>
                  <Save className="w-3.5 h-3.5" /> Save
                </Button>
              </div>
              <div className="flex flex-wrap gap-1">
                {EMOJIS.map((em) => (
                  <button key={em} type="button" title="Insert emoji"
                    className="rounded border border-border px-1.5 py-0.5 text-sm hover:bg-muted transition-colors"
                    onClick={() => insertEmoji(ev.id, 'email', em)}>{em}</button>
                ))}
              </div>
              <Textarea rows={4}
                ref={(el) => { tplRefs.current[`${ev.id}:email`] = el; }}
                value={ev.template_email ?? ''}
                placeholder="EMAIL message for this event..."
                onChange={(e) => setEvents(events.map((x) => (x.id === ev.id ? { ...x, template_email: e.target.value } : x)))} />
            </Card>
          ))}
        </TabsContent>

        {/* EVENTS */}
        <TabsContent value="events" className="space-y-4">
          {events.map((ev) => (
            <Card key={ev.id} className="p-4">
              <div className="flex items-center justify-between mb-3">
                <p className="font-medium">{EVENT_LABELS[ev.id] ?? ev.id}</p>
                <Switch checked={ev.enabled} onCheckedChange={(v) => setEvents(events.map((e) => (e.id === ev.id ? { ...e, enabled: v } : e)))} />
              </div>
              <div className="flex flex-wrap gap-4 mb-3">
                {CHANNELS.map((meta) => (
                  <label key={meta.id} className="flex items-center gap-2 text-sm">
                    <Checkbox checked={ev.channels.includes(meta.id)}
                      onCheckedChange={(v) => setEvents(events.map((e) => e.id === ev.id ? { ...e, channels: v ? [...e.channels, meta.id] : e.channels.filter((x) => x !== meta.id) } : e))} />
                    {meta.label}
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap gap-4 mb-3">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={ev.notify_admin} onCheckedChange={(v) => setEvents(events.map((e) => e.id === ev.id ? { ...e, notify_admin: !!v } : e))} /> Notify admin
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={ev.notify_customer} onCheckedChange={(v) => setEvents(events.map((e) => e.id === ev.id ? { ...e, notify_customer: !!v } : e))} /> Notify customer
                </label>
              </div>
              {ev.id === 'low_stock' && (
                <div className="mb-3 space-y-1.5">
                  <Label className="text-xs">Low stock threshold (≤)</Label>
                  <Input type="number" className="w-32" value={ev.extra?.low_stock_threshold ?? 5}
                    onChange={(e) => setEvents(events.map((x) => x.id === ev.id ? { ...x, extra: { ...x.extra, low_stock_threshold: Number(e.target.value) } } : x))} />
                </div>
              )}
              <p className="text-[11px] text-muted-foreground mb-3">Message content is edited in the <strong>Templates</strong> tab.</p>
              <Button size="sm" className="gap-1.5" disabled={saving} onClick={() => saveEvent(ev)}>
                <Save className="w-3.5 h-3.5" /> Save event
              </Button>
            </Card>
          ))}
        </TabsContent>

        {/* RECIPIENTS */}
        <TabsContent value="recipients" className="space-y-4">
          <div className="text-sm text-muted-foreground">
            Who receives the <Badge variant="secondary">admin</Badge> notifications. Customer ones use the order/registration's own data.
          </div>
          {recipients.map((r) => (
            <Card key={r.id} className="p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <Input value={r.label} placeholder="Label (e.g. Manager)"
                  onChange={(e) => setRecipients(recipients.map((x) => x.id === r.id ? { ...x, label: e.target.value } : x))} />
                <div className="flex items-center gap-2 shrink-0">
                  <Switch checked={r.active} onCheckedChange={(v) => setRecipients(recipients.map((x) => x.id === r.id ? { ...x, active: v } : x))} />
                  <Button size="icon" variant="ghost" onClick={() => deleteRecipient(r.id)}><Trash2 className="w-4 h-4 text-destructive" /></Button>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1"><Label className="text-[11px] text-muted-foreground">Email</Label>
                  <Input value={r.email ?? ''} placeholder="you@company.com" onChange={(e) => setRecipients(recipients.map((x) => x.id === r.id ? { ...x, email: e.target.value } : x))} /></div>
                <div className="space-y-1"><Label className="text-[11px] text-muted-foreground">SMS</Label>
                  <PhoneInput value={r.phone ?? ''} onChange={(v) => setRecipients(recipients.map((x) => x.id === r.id ? { ...x, phone: v } : x))} /></div>
                <div className="space-y-1"><Label className="text-[11px] text-muted-foreground">WhatsApp</Label>
                  <PhoneInput value={r.whatsapp ?? ''} onChange={(v) => setRecipients(recipients.map((x) => x.id === r.id ? { ...x, whatsapp: v } : x))} /></div>
              </div>
              <Button size="sm" className="gap-1.5" disabled={saving} onClick={() => saveRecipient(r)}><Save className="w-3.5 h-3.5" /> Save</Button>
            </Card>
          ))}
          <Button variant="outline" onClick={addRecipient} className="gap-1.5"><Plus className="w-4 h-4" /> Add recipient</Button>
        </TabsContent>
      </Tabs>
    </div>
  );
}
