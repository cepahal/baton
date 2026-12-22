export const NOTE_PAD_DRAG_TYPE = "application/x-baton-note-pad";

type Props = {
  onClick(canvasBox: DOMRect): void;
};

export function NotePad({ onClick }: Props) {
  return (
    <button
      type="button"
      className="note-pad"
      aria-label="Add a sticky note"
      title="Drag onto the canvas to add a sticky note"
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(NOTE_PAD_DRAG_TYPE, "1");
        e.dataTransfer.setData("text/plain", "Baton sticky note");
        e.dataTransfer.effectAllowed = "copy";
      }}
      onClick={(e) => {
        const box = (e.currentTarget.closest(".canvas") ?? e.currentTarget).getBoundingClientRect();
        onClick(box);
      }}
    >
      <span className="note-pad-sheet note-pad-under" aria-hidden />
      <span className="note-pad-sheet" aria-hidden>
        <span className="note-pad-curl" />
      </span>
    </button>
  );
}
