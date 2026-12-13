import {
  formatBytes,
  isInlineImage,
  isPreviewableText,
  NOTE_TEXT_MAX,
  type Note,
  type NoteColor,
  type NoteFile,
} from "@baton/core";
import { useEffect, useRef, useState } from "react";
import { batonFetch, downloadMcpNoteFile, embedded } from "../../lib/mcp-app.js";
import { blobUrl, NOTE_COLORS } from "../../lib/notes-api.js";

type Props = {
  note: Note;
  onText(text: string): void;
  onColor(color: NoteColor): void;
  onFiles?(files: File[]): void;
  onRemoveFile(file: NoteFile): void;
  onDelete(): void;
  onClose(): void;
};

const COLOR_NAMES: Record<NoteColor, string> = {
  yellow: "Yellow",
  pink: "Pink",
  orange: "Orange",
  blue: "Baby blue",
};

/** Largest text file shown in the preview; bigger ones are cut. */
const TEXT_PREVIEW_MAX = 200_000;

/** A sticky note opened up: its text (editable), its files, and its color. */
export function NotePreview({
  note,
  onText,
  onColor,
  onFiles,
  onRemoveFile,
  onDelete,
  onClose,
}: Props) {
  const [text, setText] = useState(note.text);
  const textRef = useRef(text);
  textRef.current = text;
  const fileInput = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => dialog.current?.focus(), []);
  // Someone else changed the note while it's open: show theirs unless we're typing.
  const typing = useRef(false);
  useEffect(() => {
    if (!typing.current) setText(note.text);
  }, [note.text]);

  const save = () => {
    typing.current = false;
    if (textRef.current !== note.text) onText(textRef.current);
  };
  const close = () => {
    save();
    onClose();
  };

  return (
    <div className="handoff-backdrop">
      <div
        ref={dialog}
        tabIndex={-1}
        className={`note-preview note-${note.color}`}
        role="dialog"
        aria-modal="true"
        aria-label="Sticky note"
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
        }}
        onDragOver={(e) => {
          if (onFiles && Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault();
        }}
        onDrop={(e) => {
          if (e.dataTransfer.files.length === 0) return;
          e.preventDefault();
          onFiles?.(Array.from(e.dataTransfer.files));
        }}
      >
        <header className="note-preview-head">
          <fieldset className="note-swatches" aria-label="Note color">
            {NOTE_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={note.color === c}
                aria-label={COLOR_NAMES[c]}
                title={COLOR_NAMES[c]}
                className={`note-swatch note-${c}${note.color === c ? " is-on" : ""}`}
                onClick={() => onColor(c)}
              />
            ))}
          </fieldset>
          <span className="note-preview-meta">
            {note.author ? `${note.author} Â· ` : ""}
            {new Date(note.updatedAt).toLocaleString()}
          </span>
          <button type="button" className="handoff-close" aria-label="Close" onClick={close}>
            Ã—
          </button>
        </header>
        <textarea
          className="note-preview-text"
          value={text}
          maxLength={NOTE_TEXT_MAX}
          placeholder="Write somethingâ€¦"
          aria-label="Note text"
          onChange={(e) => {
            typing.current = true;
            setText(e.target.value);
          }}
          onBlur={save}
        />
        {note.files.length > 0 && (
          <ul className="note-preview-files">
            {note.files.map((f) => (
              <li key={`${f.sha256}/${f.name}`}>
                <FilePreview file={f} />
                <div className="note-file-row">
                  <FileDownload file={f} />
                  <span>{formatBytes(f.size)}</span>
                  <button
                    type="button"
                    className="note-file-remove"
                    aria-label={`Remove ${f.name}`}
                    onClick={() => onRemoveFile(f)}
                  >
                    Ã—
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <footer className="note-preview-foot">
          {onFiles && (
            <>
              <button type="button" className="note-btn" onClick={() => fileInput.current?.click()}>
                Attach files
              </button>
              <span className="note-preview-tip">
                Drag the note onto a session to send it a copy.
              </span>
            </>
          )}
          <button type="button" className="note-btn is-danger" onClick={onDelete}>
            Take down
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length > 0) onFiles?.(files);
            }}
          />
        </footer>
      </div>
    </div>
  );
}

function FilePreview({ file }: { file: NoteFile }) {
  if (isInlineImage(file.mime)) {
    return <ImagePreview file={file} />;
  }
  if (isPreviewableText(file.mime, file.name)) return <TextPreview file={file} />;
  return null;
}

function ImagePreview({ file }: { file: NoteFile }) {
  const [src, setSrc] = useState<string>();
  const url = blobUrl(file);
  useEffect(() => {
    if (!embedded) return;
    const abort = new AbortController();
    batonFetch(url, { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        if (abort.signal.aborted) return;
        const reader = new FileReader();
        reader.onload = () => {
          if (!abort.signal.aborted) setSrc(String(reader.result));
        };
        reader.readAsDataURL(blob.slice(0, blob.size, file.mime));
      })
      .catch(() => {
        if (!abort.signal.aborted) setSrc(undefined);
      });
    return () => abort.abort();
  }, [url, file.mime]);
  return <img className="note-preview-image" src={embedded ? src : url} alt={file.name} />;
}

function FileDownload({ file }: { file: NoteFile }) {
  const [error, setError] = useState("");
  const url = blobUrl(file, true);
  if (!embedded)
    return (
      <a className="note-file-name" href={url} download={file.name}>
        {file.name}
      </a>
    );
  return (
    <span>
      <button
        type="button"
        className="note-btn"
        onClick={() => {
          setError("");
          void downloadMcpNoteFile(file.sha256, file.name).catch((error: unknown) => {
            setError(error instanceof Error ? error.message : "Couldn't load this file.");
          });
        }}
      >
        {file.name}
      </button>
      {error && <span role="alert">{error}</span>}
    </span>
  );
}

function TextPreview({ file }: { file: NoteFile }) {
  const [text, setText] = useState<string | undefined>(undefined);
  useEffect(() => {
    const abort = new AbortController();
    batonFetch(blobUrl(file, true), { signal: abort.signal })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(
        (t) => setText(t.length > TEXT_PREVIEW_MAX ? `${t.slice(0, TEXT_PREVIEW_MAX)}\nâ€¦` : t),
        () => {
          if (!abort.signal.aborted) setText("(couldn't load this file)");
        },
      );
    return () => abort.abort();
  }, [file]);
  return <pre className="note-preview-pre">{text ?? "Loadingâ€¦"}</pre>;
}
