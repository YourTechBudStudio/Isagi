/** Whether the user has text selected that starts or ends inside `root`. */
export function holdsSelection(root: Element): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  return root.contains(selection.anchorNode) || root.contains(selection.focusNode);
}
