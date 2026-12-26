import { useState } from "react";
import { Check, MessageCircle, Smartphone, X } from "lucide-react";
import { rpc } from "../api.js";
import { Badge, Button, Empty, ErrorBox, Loading, PageHeader, Segmented, ago, useAction, useLoad, whatsappLink } from "../ui.jsx";

const STATUS = { pending: ["À confirmer", "warning"], approved: ["Confirmé", "success"], revoked: ["Refusé", "danger"] };

export default function Phones({ onChange }) {
  const [status, setStatus] = useState("pending");
  const { data, error, loading, reload } = useLoad(() => rpc("admin_list_phone_devices"));
  const { busy, run } = useAction();
  const rows = (data || []).filter((row) => row.status === status);

  const decide = (row, approved) => {
    const question = approved
      ? `Avez-vous reçu le code ${row.code} par WhatsApp depuis le +${row.phone} ? Cet appareil aura accès aux données de ce numéro.`
      : `Retirer l'accès de cet appareil au +${row.phone} ?`;
    if (!window.confirm(question)) return;
    run(row.id, () => rpc("admin_set_phone_device", { p_id: row.id, p_approved: approved }), approved ? "Numéro confirmé." : "Accès retiré.")
      .then((ok) => { if (ok) { reload(); onChange?.(); } });
  };

  return (
    <>
      <PageHeader title="Numéros à confirmer" subtitle="Ne confirmez que si le même code vous arrive par WhatsApp depuis ce numéro." />
      <div className="toolbar">
        <Segmented value={status} onChange={setStatus} options={[
          { value: "pending", label: "À confirmer" }, { value: "approved", label: "Confirmés" }, { value: "revoked", label: "Refusés" },
        ]} />
      </div>
      <section className="card">
        <ErrorBox error={error} onRetry={reload} />
        {loading && !data ? <Loading /> : null}
        {data && !rows.length ? <Empty icon={Smartphone} title="Aucun numéro ici">Les nouvelles demandes arrivent dans « À confirmer ».</Empty> : null}
        <ul className="rows">
          {rows.map((row) => (
            <li key={row.id} className="row-item">
              <div className="row-main">
                <strong>+{row.phone} · code {row.code}</strong>
                <span>{[row.provider_name ? `Prestataire : ${row.provider_name}` : "Client", ago(row.created_at), row.other_devices ? "déjà confirmé sur un autre appareil" : ""].filter(Boolean).join(" · ")}</span>
              </div>
              <div className="row-actions">
                <Badge tone={STATUS[row.status]?.[1]}>{STATUS[row.status]?.[0]}</Badge>
                <a className="btn btn-secondary" href={whatsappLink(`+${row.phone}`)} target="_blank" rel="noreferrer"><MessageCircle size={15} aria-hidden="true" />WhatsApp</a>
                {row.status !== "approved" ? <Button variant="primary" icon={Check} busy={busy === row.id} onClick={() => decide(row, true)}>Confirmer</Button> : null}
                {row.status !== "revoked" ? <Button icon={X} busy={busy === row.id} onClick={() => decide(row, false)}>{row.status === "approved" ? "Retirer" : "Refuser"}</Button> : null}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
