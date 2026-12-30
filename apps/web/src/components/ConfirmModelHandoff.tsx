import { useEffect, useRef } from "react";

export function ConfirmModelHandoff({
  from,
  to,
  delegations,
  busy,
  onConfirm,
  onCancel,
}: {
  from: string;
  to: string;
  delegations: { id: string; title: string }[];
  busy: boolean;
  onConfirm(): void;
  onCancel(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  const several = delegations.length > 1;
  return (
    <dialog
      ref={dialog}
      className="model-handoff"
      aria-labelledby="model-handoff-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id="model-handoff-title">Confirm handoff?</h2>
      <p className="handoff-route">
        {from} <span aria-hidden="true">→</span> {to}
      </p>
      <p>
        {several
          ? `The entire context of these ${delegations.length} delegations will be reread on the next turn.`
          : "This delegation's entire context will be reread on the next turn."}
      </p>
      <ul>
        {delegations.map((delegation) => (
          <li key={delegation.id}>{delegation.title}</li>
        ))}
      </ul>
      <footer className="handoff-actions">
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="primary" disabled={busy} onClick={onConfirm}>
          {busy ? "Handing off…" : "Confirm handoff"}
        </button>
      </footer>
    </dialog>
  );
}
