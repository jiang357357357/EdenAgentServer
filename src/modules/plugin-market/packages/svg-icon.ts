import { DOMParser, type Element } from '@xmldom/xmldom'

const namespace = 'http://www.w3.org/2000/svg'
const tags = new Set(['g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon'])
const numeric = new Set(['x', 'y', 'x1', 'y1', 'x2', 'y2', 'rx', 'ry', 'cx', 'cy', 'r', 'width', 'height',
  'opacity', 'fill-opacity', 'stroke-opacity', 'stroke-width', 'stroke-miterlimit', 'stroke-dashoffset', 'pathLength'])
const choices = new Map([
  ['stroke-linecap', ['round', 'square', 'butt']], ['stroke-linejoin', ['round', 'bevel', 'miter']],
  ['fill-rule', ['evenodd', 'nonzero']], ['clip-rule', ['evenodd', 'nonzero']],
])

function allowed(name: string, value: string) {
  if (numeric.has(name)) return /^[-+]?(?:\d*\.?\d+)(?:[eE][+-]?\d+)?%?$/.test(value)
  if (name === 'fill' || name === 'stroke') return /^(?:[a-z]+|#[0-9a-f]{3,8}|rgba?\([\d.,% ]+\))$/i.test(value)
  if (name === 'd') return /^[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE+.,\s-]*$/.test(value)
  if (name === 'points' || name === 'stroke-dasharray') return /^[0-9eE+.,\s-]+$/.test(value)
  if (name === 'transform') return /^(?:(?:translate|scale|rotate|matrix|skew[XY])\([0-9eE+.,\s-]+\)[\s,]*)+$/.test(value)
  return choices.get(name)?.includes(value)
}

function attributes(node: Element, depth: number) {
  let attrs = ''
  for (let i = 0; i < node.attributes.length; i++) {
    const { name, value } = node.attributes.item(i)!
    if (!depth && (name === 'viewBox' || (name === 'xmlns' && value === namespace))) continue
    if (!allowed(name, value)) throw new Error('Unsupported SVG attribute: ' + name)
    if (!depth && (name === 'width' || name === 'height')) continue
    attrs += ' ' + name + '="' + value + '"'
  }
  return attrs
}

// Rebuild only static geometry. Never pass author markup, styles or references through.
function geometry(node: Element, depth: number): string {
  const tag = node.tagName
  if (depth > 16 || (depth ? !tags.has(tag) : tag !== 'svg')) throw new Error('Unsupported SVG element')
  let attrs = attributes(node, depth)
  let children = ''
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) children += geometry(child as Element, depth + 1)
    else if (child.nodeType !== 3 || child.nodeValue?.trim()) throw new Error('SVG icons must contain only shapes')
  }
  if (!depth) attrs += ' xmlns="' + namespace + '" viewBox="' + viewBox(node) + '"'
  return '<' + tag + attrs + '>' + children + '</' + tag + '>'
}

function viewBox(root: Element) {
  const box = root.getAttribute('viewBox') || '0 0 ' + root.getAttribute('width') + ' ' + root.getAttribute('height')
  const values = box.trim().split(/[\s,]+/).map(Number)
  if (values.length !== 4 || !values.every(Number.isFinite) || values[2]! <= 0 || values[3]! <= 0)
    throw new Error('SVG icon needs a valid viewBox')
  return values.join(' ')
}

export function staticSvgIcon(bytes: Buffer) {
  const xml = new TextDecoder('utf8', { fatal: true }).decode(bytes).trim()
  if (/[&]|<[\?!]/.test(xml) || xml.split('<').length > 513) throw new Error('Unsupported SVG declaration or complexity')
  const document = new DOMParser({ onError: () => { throw new Error('Invalid SVG markup') } }).parseFromString(xml, 'image/svg+xml')
  if (!document.documentElement || document.childNodes.length !== 1) throw new Error('Invalid SVG icon')
  return Buffer.from(geometry(document.documentElement, 0))
}
