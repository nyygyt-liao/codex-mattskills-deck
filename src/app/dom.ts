export interface ElementProps {
  className?: string;
  text?: string;
  title?: string;
  attrs?: Record<string, string>;
  on?: Partial<{ [E in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[E]) => void }>;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElementProps = {},
  ...children: Array<Node | string | number | null | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className !== undefined) node.className = props.className;
  if (props.text !== undefined) node.textContent = props.text;
  if (props.title !== undefined) node.title = props.title;
  if (props.attrs !== undefined) {
    for (const [key, value] of Object.entries(props.attrs)) node.setAttribute(key, value);
  }
  if (props.on !== undefined) {
    for (const [event, handler] of Object.entries(props.on)) {
      node.addEventListener(event, handler as EventListener);
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === "number" ? String(child) : child);
  }
  return node;
}

export function button(
  label: string,
  options: {
    variant?: "primary" | "ghost" | "danger" | "default";
    disabled?: boolean;
    title?: string;
    attrs?: Record<string, string>;
    onClick?: () => void;
  } = {}
): HTMLButtonElement {
  const className = options.variant === "primary" ? "btn btn-primary cursor-interaction" : options.variant === "ghost" ? "btn btn-ghost cursor-interaction" : options.variant === "danger" ? "btn btn-danger cursor-interaction" : "btn cursor-interaction";
  return el("button", {
    className,
    text: label,
    ...(options.title === undefined ? {} : { title: options.title }),
    attrs: { type: "button", ...(options.disabled === true ? { disabled: "true" } : {}), ...(options.attrs ?? {}) },
    on: {
      click: (event) => {
        event.preventDefault();
        if (options.disabled !== true) options.onClick?.();
      }
    }
  }) as HTMLButtonElement;
}

export function input(
  value: string,
  options: { placeholder?: string; label?: string; type?: string; disabled?: boolean; attrs?: Record<string, string>; onInput?: (value: string) => void } = {}
): HTMLInputElement {
  const node = el("input", {
    className: "inline-input cursor-interaction",
    attrs: {
      type: options.type ?? "text",
      value,
      ...(options.placeholder === undefined ? {} : { placeholder: options.placeholder }),
      ...(options.label === undefined ? {} : { "aria-label": options.label }),
      ...(options.disabled === true ? { disabled: "true" } : {}),
      ...(options.attrs ?? {})
    },
    on: {
      input: (event) => options.onInput?.((event.target as HTMLInputElement).value)
    }
  }) as HTMLInputElement;
  node.value = value;
  return node;
}

export function textarea(
  value: string,
  options: { placeholder?: string; label?: string; rows?: number; attrs?: Record<string, string>; onInput?: (value: string) => void } = {}
): HTMLTextAreaElement {
  const node = el("textarea", {
    className: "inline-textarea cursor-interaction",
    text: value,
    attrs: {
      rows: String(options.rows ?? 4),
      ...(options.placeholder === undefined ? {} : { placeholder: options.placeholder }),
      ...(options.label === undefined ? {} : { "aria-label": options.label }),
      ...(options.attrs ?? {})
    },
    on: {
      input: (event) => options.onInput?.((event.target as HTMLTextAreaElement).value)
    }
  }) as HTMLTextAreaElement;
  node.value = value;
  return node;
}

export function select(
  value: string,
  choices: Array<{ value: string; label: string }>,
  options: { label?: string; onInput?: (value: string) => void } = {}
): HTMLSelectElement {
  const node = el("select", {
    className: "inline-input cursor-interaction",
    attrs: { ...(options.label === undefined ? {} : { "aria-label": options.label }) },
    on: { change: (event) => options.onInput?.((event.target as HTMLSelectElement).value) }
  }) as HTMLSelectElement;
  for (const choice of choices) {
    const option = el("option", { text: choice.label, attrs: { value: choice.value } }) as HTMLOptionElement;
    node.append(option);
  }
  node.value = value;
  return node;
}

export function checkbox(label: string, checked: boolean, onInput: (checked: boolean) => void): HTMLElement {
  const box = el("input", {
    attrs: { type: "checkbox", ...(checked ? { checked: "checked" } : {}) },
    on: { change: (event) => onInput((event.target as HTMLInputElement).checked) }
  }) as HTMLInputElement;
  box.checked = checked;
  return el("label", { className: "check-row" }, box, el("span", { text: label }));
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Sandboxed iframes can deny the async clipboard API; fall back to execCommand.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
