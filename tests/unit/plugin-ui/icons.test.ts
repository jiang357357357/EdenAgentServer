import assert from 'node:assert/strict'
import test from 'node:test'
import { extensionIconSchema, extensionIconNames, pluginUiDocumentSchema } from '@eden/api'
import { packageUiModules } from '../../../src/modules/plugin-market/packages/ui-modules.ts'

function inspect(icon: string, content: Buffer | string, version = 2) {
  const manifest = { id: 'sample', name: 'Example', components: { ui: [{ id: 'main', entry: 'ui.json', enabledByDefault: true }] } }
  const view = { id: 'demo', title: 'Demo', slot: 'page', ...(version === 2 && { entry: 'view.html' }) }
  const doc = { schemaVersion: 1, apiVersion: version, type: 'module', entry: 'main.js', icon, views: [view] }
  const files = new Map([['ui.json', Buffer.from(JSON.stringify(doc))], ['main.js', Buffer.from('test')],
    ['view.html', Buffer.from('hello')], [icon, Buffer.from(content)]])
  return packageUiModules({ manifest, revision: '1'.repeat(64), files }, () => true)[0]!
}

test('extension icon declarations accept supported names and package paths only', () => {
  for (const name of extensionIconNames) assert.equal(extensionIconSchema.safeParse('lucide:' + name).success, true)
  for (const value of ['lucide:unknown', 'https://a/b.png', 'data:image/png;base64,AA', '/foo.svg', 'D:/file.svg',
    '..\\escape.svg', 'a/../x.svg', 'images//file.svg', 'x.gif', 'x.js', 'x.svg#abc', 'file.svg\u0000']) {
    assert.equal(extensionIconSchema.safeParse(value).success, false, value)
  }
  const item = inspect('lucide:calendar', '')
  assert.equal(item.document.icon, 'lucide:calendar')
  assert.equal(pluginUiDocumentSchema.safeParse({ ...item.document, icon: '/absolute.png' }).success, false)
})

test('SVG is reconstructed as static geometry for legacy and current views', () => {
  const icon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><g stroke-width="2"><path d="M3 4h12v6Z"/></g></svg>'
  for (const version of [1, 2]) {
    const result = inspect('icons/图标.svg', icon, version)
    const data = result.resources![':icon:icons/图标.svg']!
    assert.match(data, /^data:image\/svg\+xml;base64,/)
    assert.match(Buffer.from(data.split(',')[1]!, 'base64').toString(), /xmlns="http:\/\/www.w3.org\/2000\/svg"/)
    assert.equal(result.assets![':icon:icons/图标.svg']!.byteLength, data.length)
  }
  for (const node of ['<script/>', '<image href="https://example.com"/>', '<path onload="x()"/>',
    '<style/>', '<g style="display:none"/>', '<rect fill="url(#x)"/>', '<foreignObject/>', '<animate/>',
    '<use href="#id"/>', '<path d="&quot;"/>', '<svg/>', '<path d="M0 0">']) {
    assert.throws(() => inspect('icon.svg', '<svg viewBox="0 0 24 24">' + node + '</svg>'), /图标/)
  }
  assert.throws(() => inspect('icon.svg', '<!DOCTYPE svg>' + icon), /图标/)
  assert.throws(() => inspect('icon.svg', Buffer.alloc(65537)), /64 KiB/)
})

test('static PNG data is validated before installation', () => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  assert.equal(inspect('logo.png', image).resources![':icon:logo.png'], 'data:image/png;base64,' + image.toString('base64'))
  assert.throws(() => inspect('logo.png', '<svg/>'), /图标/)
  assert.throws(() => inspect('logo.png', image.subarray(0, 26)), /图标/)
  image.writeUInt32BE(99999, 16)
  assert.throws(() => inspect('logo.png', image), /图标/)
})
