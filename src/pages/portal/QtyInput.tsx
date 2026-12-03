import { useState, type ComponentProps } from "react";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";

type Props = Omit<ComponentProps<typeof Input>, "value" | "onChange" | "min" | "type" | "onBlur" | "onKeyDown"> & {
  value: number;
  min?: number | null;
  /** So recebe inteiro >= minimo. */
  onCommit: (quantidade: number) => void;
};

// O que o cliente digita fica num rascunho: aplicar o minimo a cada tecla
// concatenava o resto ao valor forcado (minimo 10, digitar 25 virava 105).
// Valor valido sobe na hora; vazio ou abaixo do minimo so e corrigido ao sair
// do campo (o blur acontece antes do clique em "Add"/"NEXT").
const QtyInput = ({ value, min, onCommit, ...rest }: Props) => {
  const piso = Math.max(Math.floor(Number(min)) || 1, 1);
  const [rascunho, setRascunho] = useState<string | null>(null);
  const ler = (texto: string) => {
    const n = Math.floor(Number(texto));
    return Number.isFinite(n) && n >= piso ? n : null;
  };
  return (
    <Input
      {...rest}
      type="number"
      min={piso}
      value={rascunho ?? value}
      onChange={(e) => {
        setRascunho(e.target.value);
        const n = ler(e.target.value);
        if (n !== null) onCommit(n);
      }}
      onBlur={() => {
        if (rascunho === null) return;
        if (ler(rascunho) === null) {
          onCommit(piso);
          if (rascunho !== "") toast.warning(`Minimum order quantity is ${piso}`);
        }
        setRascunho(null);
      }}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
    />
  );
};

export default QtyInput;
