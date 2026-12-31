/** `horizontal` puts children side by side, `vertical` stacks them (Split.js's names). */
export type SplitDir = 'horizontal' | 'vertical';

/** Children with their share of the split in percent, in the same order. */
export interface SplitNode<T> {
  dir: SplitDir;
  children: PaneNode<T>[];
  sizes: number[];
}

/** A tab's layout: one pane, or a split of panes and further splits. */
export type PaneNode<T> = T | SplitNode<T>;

export const isSplit = <T>(node: PaneNode<T>): node is SplitNode<T> =>
  typeof node === 'object' && node !== null && Array.isArray((node as SplitNode<T>).children);

/** Panes in reading order: left to right, top to bottom. */
export function leaves<T>(node: PaneNode<T> | null): T[] {
  if (node === null) return [];
  return isSplit(node) ? node.children.flatMap((child) => leaves(child)) : [node];
}

export function mapTree<T, U>(node: PaneNode<T>, map: (leaf: T) => U): PaneNode<U> {
  if (!isSplit(node)) return map(node);
  return { dir: node.dir, sizes: [...node.sizes], children: node.children.map((child) => mapTree(child, map)) };
}

function parentOf<T>(root: PaneNode<T>, target: PaneNode<T>): SplitNode<T> | null {
  if (!isSplit(root)) return null;
  for (const child of root.children) {
    if (child === target) return root;
    const found = parentOf(child, target);
    if (found) return found;
  }
  return null;
}

/**
 * Puts `node` where `old` was and returns the new root. A split going the same way as its new
 * parent is merged into it, its sizes scaled to `old`'s share, so dividers never nest needlessly.
 */
function replace<T>(root: PaneNode<T>, old: PaneNode<T>, node: PaneNode<T>): PaneNode<T> {
  const parent = parentOf(root, old);
  if (!parent) return node;
  const index = parent.children.indexOf(old);
  if (isSplit(node) && node.dir === parent.dir) {
    const share = parent.sizes[index];
    parent.children.splice(index, 1, ...node.children);
    parent.sizes.splice(index, 1, ...node.sizes.map((size) => (size * share) / 100));
  } else {
    parent.children[index] = node;
  }
  return root;
}

/** Adds `added` right after `target`, splitting only the target's space; every other pane keeps its size. */
export function splitAt<T>(root: PaneNode<T>, target: T, added: T, dir: SplitDir): PaneNode<T> {
  const parent = parentOf(root, target);
  if (parent?.dir === dir) {
    const index = parent.children.indexOf(target);
    const half = parent.sizes[index] / 2;
    parent.children.splice(index + 1, 0, added);
    parent.sizes.splice(index, 1, half, half);
    return root;
  }
  return replace(root, target, { dir, children: [target, added], sizes: [50, 50] });
}

/**
 * Removes `target`. Its space goes to the neighbour before it (after it when it was first), and
 * `next` is the pane in that neighbour nearest to where `target` was, to take focus.
 */
export function removeAt<T>(root: PaneNode<T>, target: T): { root: PaneNode<T> | null; next: T | null } {
  if (root === target) return { root: null, next: null };
  const parent = parentOf(root, target);
  if (!parent) return { root, next: null };
  const index = parent.children.indexOf(target);
  const neighbour = index > 0 ? index - 1 : 1;
  const near = leaves(parent.children[neighbour]);
  const next = index > 0 ? near[near.length - 1] : near[0];
  parent.sizes[neighbour] += parent.sizes[index];
  parent.children.splice(index, 1);
  parent.sizes.splice(index, 1);
  return { root: parent.children.length === 1 ? replace(root, parent, parent.children[0]) : root, next };
}
