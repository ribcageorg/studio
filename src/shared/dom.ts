import type { RigSpec } from '../spec/types';

const activeWidgetElements = new WeakSet<HTMLElement>();

export function markWidgetMounted(el: HTMLElement): void {
  activeWidgetElements.add(el);
  el.setAttribute('data-ribcage-mounted', 'true');
}

export function unmarkWidgetMounted(el: HTMLElement): void {
  activeWidgetElements.delete(el);
  el.removeAttribute('data-ribcage-mounted');
}

export function isWidgetMounted(el: HTMLElement): boolean {
  return activeWidgetElements.has(el) || el.getAttribute('data-ribcage-mounted') === 'true';
}

export function readSpecSourceFromElement(el: HTMLElement): string | null {
  const attr = el.getAttribute('data-spec');
  if (attr && attr.trim().length > 0) {
    return attr.trim();
  }
  const script = el.querySelector<HTMLScriptElement>('script[type="application/json"]');
  if (script && script.textContent && script.textContent.trim().length > 0) {
    return script.textContent.trim();
  }
  return null;
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (textContent !== undefined) node.textContent = textContent;
  return node;
}

export interface FlattenedRigNode {
  id: string;
  isRoot: boolean;
  mountName?: string;
  parentFrame?: string;
  spec: RigSpec;
}

export function flattenRigHierarchy(root: RigSpec): FlattenedRigNode[] {
  const result: FlattenedRigNode[] = [
    {
      id: `root:${root.name}`,
      isRoot: true,
      spec: root,
    },
  ];

  const visit = (spec: RigSpec, prefix: string) => {
    for (const mount of spec.mounts) {
      const id = `${prefix}/${mount.name}:${mount.rig.name}`;
      result.push({
        id,
        isRoot: false,
        mountName: mount.name,
        parentFrame: mount.parent,
        spec: mount.rig,
      });
      visit(mount.rig, id);
    }
  };

  visit(root, root.name);
  return result;
}
