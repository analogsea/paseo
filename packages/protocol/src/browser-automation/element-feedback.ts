import { z } from "zod";

export const BrowserElementDescriptionSchema = z.object({
  tag: z.string(),
  text: z.string().max(500),
  selector: z.string(),
  url: z.string(),
  outerHTML: z.string().max(2000),
  computedStyles: z.record(z.string(), z.string()),
  boundingRect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  reactSource: z
    .object({
      fileName: z.string().nullable(),
      lineNumber: z.number().nullable(),
      columnNumber: z.number().nullable(),
      componentName: z.string().nullable(),
    })
    .nullable(),
  parentChain: z.array(z.string()).max(5),
  children: z.array(z.string()).max(9),
});

type BrowserElementDescription = z.infer<typeof BrowserElementDescriptionSchema>;

// Shared by the click-to-select UI and the CLI's snapshot-ref evaluation.
export const BROWSER_ELEMENT_DESCRIPTION_SCRIPT = `
function buildSelector(el) {
  if (el.id) return '#' + el.id;
  var path = [];
  while (el && el.nodeType === 1) {
    var seg = el.tagName.toLowerCase();
    if (el.id) { path.unshift('#' + el.id); break; }
    var sib = el, nth = 1;
    while (sib = sib.previousElementSibling) { if (sib.tagName === el.tagName) nth++; }
    if (nth > 1) seg += ':nth-of-type(' + nth + ')';
    path.unshift(seg);
    el = el.parentElement;
  }
  return path.join(' > ');
}
function getReactSource(el) {
  var keys = Object.keys(el);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i].startsWith('__reactFiber$') || keys[i].startsWith('__reactInternalInstance$')) {
      var fiber = el[keys[i]];
      while (fiber) {
        if (fiber._debugSource) {
          return {
            fileName: fiber._debugSource.fileName || null,
            lineNumber: fiber._debugSource.lineNumber || null,
            columnNumber: fiber._debugSource.columnNumber || null,
            componentName: (fiber.type && (typeof fiber.type === 'string' ? fiber.type : fiber.type.displayName || fiber.type.name)) || null
          };
        }
        if (fiber._debugOwner) { fiber = fiber._debugOwner; }
        else if (fiber.return) { fiber = fiber.return; }
        else break;
      }
    }
  }
  return null;
}
function getParentChain(el, depth) {
  var chain = [];
  var cur = el.parentElement;
  for (var i = 0; i < (depth || 5) && cur; i++) {
    var desc = cur.tagName.toLowerCase();
    if (cur.id) desc += '#' + cur.id;
    if (cur.className && typeof cur.className === 'string') { var cls = cur.className.trim().replace(/  +/g, ' ').split(' ').slice(0,2).join('.'); if (cls) desc += '.' + cls; }
    chain.push(desc);
    cur = cur.parentElement;
  }
  return chain;
}
function getChildSummary(el, max) {
  var kids = [];
  for (var i = 0; i < Math.min(el.children.length, max || 8); i++) {
    var c = el.children[i];
    var desc = c.tagName.toLowerCase();
    if (c.id) desc += '#' + c.id;
    kids.push(desc);
  }
  if (el.children.length > (max || 8)) kids.push('...(' + el.children.length + ' total)');
  return kids;
}
function getRelevantStyles(el) {
  var cs = window.getComputedStyle(el);
  var pick = ['display','position','width','height','color','background-color','font-size','font-family','padding','margin','border','flex','grid-template-columns','gap','overflow','opacity','z-index'];
  var out = {};
  pick.forEach(function(p) {
    var v = cs.getPropertyValue(p);
    if (v && v !== 'none' && v !== 'normal' && v !== 'auto' && v !== '0px' && v !== 'rgba(0, 0, 0, 0)') out[p] = v;
  });
  return out;
}
function describeBrowserElement(el) {
  var rect = el.getBoundingClientRect();
  return {
    tag: el.tagName.toLowerCase(),
    text: (el.innerText || '').substring(0, 500),
    selector: buildSelector(el),
    url: location.href,
    outerHTML: el.outerHTML.substring(0, 2000),
    computedStyles: getRelevantStyles(el),
    boundingRect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    reactSource: getReactSource(el),
    parentChain: getParentChain(el, 5),
    children: getChildSummary(el, 8)
  };
}
`;

function truncateText(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength).trim()}...` : value;
}

export function formatBrowserElementFeedback(
  selection: BrowserElementDescription,
  feedback?: string,
): string {
  const textPreview = truncateText(selection.text.trim(), 200);
  const html = truncateText(selection.outerHTML.trim(), 800);
  const parts: string[] = [];

  if (selection.reactSource?.fileName) {
    const loc = [
      selection.reactSource.fileName,
      selection.reactSource.lineNumber != null ? `:${selection.reactSource.lineNumber}` : "",
      selection.reactSource.columnNumber != null ? `:${selection.reactSource.columnNumber}` : "",
    ].join("");
    parts.push(`source: ${selection.reactSource.componentName ?? selection.tag} @ ${loc}`);
  }

  parts.push(`selector: ${selection.selector}`);

  if (textPreview) {
    parts.push(`text: ${JSON.stringify(textPreview)}`);
  }

  parts.push(`size: ${selection.boundingRect.width}x${selection.boundingRect.height}`);

  const keyStyles = Object.entries(selection.computedStyles)
    .filter(([key]) =>
      ["display", "position", "font-size", "color", "background-color"].includes(key),
    )
    .map(([key, value]) => `${key}: ${value}`)
    .join("; ");
  if (keyStyles) {
    parts.push(`styles: ${keyStyles}`);
  }

  if (selection.parentChain.length > 0) {
    parts.push(`parents: ${selection.parentChain.slice(0, 3).join(" > ")}`);
  }

  const comment = feedback?.trim();
  if (comment) {
    parts.push(`feedback: ${comment}`);
  }

  return [
    `<browser-element url="${selection.url}">`,
    parts.map((part) => `  ${part}`).join("\n"),
    `  html: ${html}`,
    `</browser-element>`,
  ].join("\n");
}
