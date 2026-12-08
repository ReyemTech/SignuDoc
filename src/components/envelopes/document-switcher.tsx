type DocumentSwitcherProps = {
  activeDocumentId: string;
  documents: readonly { id: string; filename: string; pageCount: number }[];
  onChange: (id: string) => void;
};

export function DocumentSwitcher({
  activeDocumentId,
  documents,
  onChange,
}: DocumentSwitcherProps) {
  return (
    <label className="grid min-w-0 gap-1.5 text-sm font-semibold text-(--secondary)">
      Active document
      <select
        className="field-input w-full min-w-0"
        value={activeDocumentId}
        onChange={(event) => onChange(event.target.value)}
      >
        {documents.map((doc, index) => (
          <option key={doc.id} value={doc.id}>
            {`${index + 1}. ${doc.filename} (${doc.pageCount} ${doc.pageCount === 1 ? "page" : "pages"})`}
          </option>
        ))}
      </select>
    </label>
  );
}
