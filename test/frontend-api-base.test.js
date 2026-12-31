import assert from 'node:assert/strict'
import test from 'node:test'

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { serveFrontend } from '../src/handlers/frontend.js'
import { addSriToHtml, sriHash } from '../scripts/sri.js'

const dashboardHtml = '<!doctype html><html><head><title>Old</title><meta name="apiBase" content=""></head><body></body></html>'

const settings = {
  site_title: 'CFSM',
  favicon: '',
  csp_static: '',
  csp_api: 'https://extra.example',
  custom_head: '',
  custom_script: '',
  custom_bg: '',
  custom_bg_mobile: '',
  theme_url: ''
}

test('Workers API_BASE env is injected into frontend runtime config and CSP', async () => {
  const response = await serveFrontend(
    new Request('https://dashboard.example/'),
    {
      API_BASE: 'https://api-a.example, https://api-b.example/, http://invalid.example',
      ASSETS: {
        fetch: async () => new Response(dashboardHtml, {
          headers: { 'Content-Type': 'text/html;charset=UTF-8' }
        })
      }
    },
    settings
  )

  assert.equal(response.status, 200)

  const html = await response.text()
  assert.match(html, /<meta name="apiBase" content="https:\/\/api-a\.example,https:\/\/api-b\.example">/)
  assert.doesNotMatch(html, /http:\/\/invalid\.example/)

  const csp = response.headers.get('Content-Security-Policy') || ''
  assert.match(csp, /connect-src[^;]*https:\/\/api-a\.example/)
  assert.match(csp, /connect-src[^;]*wss:\/\/api-a\.example/)
  assert.match(csp, /connect-src[^;]*https:\/\/api-b\.example/)
  assert.match(csp, /connect-src[^;]*wss:\/\/api-b\.example/)
  assert.match(csp, /connect-src[^;]*https:\/\/extra\.example/)
  assert.match(csp, /connect-src[^;]*wss:\/\/extra\.example/)

  // SRI: local script/stylesheet tags get build-time sha384 integrity;
  // external dynamic font CSS is exempt; missing local assets fail loudly.
  const dist = mkdtempSync(join(tmpdir(), 'cfsm-sri-'))
  try {
    mkdirSync(join(dist, 'koala'))
    mkdirSync(join(dist, 'static'))
    writeFileSync(join(dist, 'koala/app.js'), 'console.log(1)')
    writeFileSync(join(dist, 'koala/app.css'), 'body{}')
    writeFileSync(join(dist, 'static/index-abc.js'), 'export {}')
    const { html: sriHtml, applied, exemptExternal } = addSriToHtml(
      '<link rel="stylesheet" href="/koala/app.css?v=81">' +
      '<script src="/koala/app.js?v=81"></script>' +
      '<script type="module" crossorigin src="/static/index-abc.js"></script>' +
      '<link rel="icon" href="favicon.ico">' +
      '<link rel="preload" as="style" href="https://fonts.googleapis.com/css2?family=X">' +
      '<link rel="stylesheet" href="https://font.emtech.cc/css/jfOpenHuninn">',
      dist)
    assert.deepEqual(applied, ['/koala/app.css?v=81', '/koala/app.js?v=81', '/static/index-abc.js'])
    assert.equal(exemptExternal.length, 2)
    assert.ok(sriHtml.includes(`integrity="${sriHash(Buffer.from('console.log(1)'))}"`))
    assert.ok(sriHtml.includes(`integrity="${sriHash(Buffer.from('body{}'))}"`))
    assert.match(sriHtml, /<link rel="icon" href="favicon\.ico">/)
    assert.doesNotMatch(sriHtml, /fonts\.googleapis\.com[^>]*integrity/)
    assert.throws(
      () => addSriToHtml('<script src="/koala/missing.js"></script>', dist),
      /missing from dist/)
  } finally {
    rmSync(dist, { recursive: true, force: true })
  }
})
