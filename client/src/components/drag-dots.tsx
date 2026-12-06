// Shared drag-handle glyph (also used by the Embeddings provider list, so the
// two reorder surfaces look identical). A component rather than a shared
// element: a module that exports a component should export only components.
export function DragDots() {
  return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="9" cy="6" r="1.5" /><circle cx="15" cy="6" r="1.5" />
        <circle cx="9" cy="12" r="1.5" /><circle cx="15" cy="12" r="1.5" />
        <circle cx="9" cy="18" r="1.5" /><circle cx="15" cy="18" r="1.5" />
      </svg>
  )
}
