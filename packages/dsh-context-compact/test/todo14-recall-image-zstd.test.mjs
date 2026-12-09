import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import {
  extractEventText,
  executeRecall,
  executeHistorySearch,
  formatImageAttachmentPlaceholder,
  resolveTurnImageSummary,
  formatImageBlockForRecall,
} from '../lib/index.js'
import { decodeSessionBytes, foldHeaders, sessionFromEvents, loadAncestorChain } from '../bin/recall-cli.mjs'

const REAL_HEX = 'da5e13eca1daf3bd877be594cc5a932e2d332cf4c624b7ea0daefc915435a604'
const REAL_HEX_2 = 'b41f90c2e8a745619d0f3e2c1a8b7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c'

function makeTempHome(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  return {
    root,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    },
  }
}

function writeObject(home, relPath, bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])) {
  const full = join(home, 'attachments', 'v1', 'objects', ...relPath.split('/'))
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, bytes)
  return full.replace(/\\/g, '/')
}

test('1. formatImageAttachmentPlaceholder: sha256 sharding, flat fallback, security rejection & non-fabrication', () => {
  const { root, cleanup } = makeTempHome('todo14-img-placeholder-')
  try {
    const shardedPath = writeObject(root, `${REAL_HEX.slice(0, 2)}/${REAL_HEX}`)
    const flatHex = '11223344556677889900aabbccddeeff00112233445566778899aabbccddeeff'
    const flatHexPath = writeObject(root, flatHex)
    const flatCustomPath = writeObject(root, 'img_custom_flat_01')
    const shardedCustomPath = writeObject(root, 'sh/sh_custom_sharded_02')

    // Explicit direct local path preserves legacy format without mediaType
    assert.equal(
      formatImageAttachmentPlaceholder({ type: 'image', localPath: 'C:\\tmp\\shot\\demo.png', mediaType: 'image/png' }, { dshHome: root }),
      '[图片: C:/tmp/shot/demo.png]',
    )

    // Real DSH attachment.attachmentId with sha256:<64hex> resolves 2-char shard
    assert.equal(
      formatImageAttachmentPlaceholder(
        { type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX}`, mediaType: 'image/png' } },
        { dshHome: root },
      ),
      `[图片: ${shardedPath} (image/png)]`,
    )

    // Case-insensitive SHA256:<UPPER_HEX> normalizes to lowercase sharded path
    assert.equal(
      formatImageAttachmentPlaceholder(
        { type: 'image', attachment: { attachmentId: `SHA256:${REAL_HEX.toUpperCase()}`, mediaType: 'image/webp' } },
        { dshHome: root },
      ),
      `[图片: ${shardedPath} (image/webp)]`,
    )

    // Bare 64-hex without sha256: prefix resolves sharded first and falls back to flat
    assert.equal(
      formatImageAttachmentPlaceholder({ type: 'image', sha256: REAL_HEX, mediaType: 'image/jpeg' }, { dshHome: root }),
      `[图片: ${shardedPath} (image/jpeg)]`,
    )
    assert.equal(
      formatImageAttachmentPlaceholder({ type: 'image', attachment: { attachmentId: `sha256:${flatHex}`, mediaType: 'image/png' } }, { dshHome: root }),
      `[图片: ${flatHexPath} (image/png)]`,
    )

    // Non-sha256 safe IDs: flat first, sharded fallback
    assert.equal(
      formatImageAttachmentPlaceholder({ type: 'image', attachment: { ref: { id: 'img_custom_flat_01', mediaType: 'image/png' } } }, { dshHome: root }),
      `[图片: ${flatCustomPath} (image/png)]`,
    )
    assert.equal(
      formatImageAttachmentPlaceholder({ type: 'image', attachment: { id: 'sh_custom_sharded_02', mediaType: 'image/png' } }, { dshHome: root }),
      `[图片: ${shardedCustomPath} (image/png)]`,
    )

    // Missing object on disk MUST fall back without fabricating path
    const missingHex = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'
    assert.equal(
      formatImageAttachmentPlaceholder({ type: 'image', attachment: { attachmentId: `sha256:${missingHex}`, mediaType: 'image/png' } }, { dshHome: root }),
      '[图片附件 (image/png)]',
    )

    // Path traversal, separators & arbitrary colon prefixes MUST be rejected
    const hostileIds = [
      '../../etc/passwd',
      '..\\..\\windows\\win.ini',
      'a/b/c',
      'a\\b\\c',
      'sha256:../../etc/passwd',
      'sha256:short1234',
      'md5:da5e13eca1daf3bd877be594cc5a932e',
      'C:/Users/example/secret.png',
      'foo:bar_baz',
      '..bad_prefix',
    ]
    for (const badId of hostileIds) {
      assert.equal(
        formatImageAttachmentPlaceholder({ type: 'image', attachment: { attachmentId: badId, mediaType: 'image/png' } }, { dshHome: root }),
        '[图片附件 (image/png)]',
        `Hostile id MUST be rejected: ${badId}`,
      )
    }
  } finally {
    cleanup()
  }
})

test('2. resolveTurnImageSummary & formatImageBlockForRecall: scoring, multi-image, anti-misbinding, wide-span silence & sanitization', () => {
  const { root, cleanup } = makeTempHome('todo14-img-summary-')
  try {
    const shardedPath = writeObject(root, `${REAL_HEX.slice(0, 2)}/${REAL_HEX}`)
    const mainSpans = [
      {
        fromTurn: 10,
        toTurn: 11,
        summary: 'T10 贴图1：顶部导航栏溢出；T10 贴图2：底部弹窗被遮挡；T11 修复 CSS 样式',
      },
      {
        fromTurn: 12,
        toTurn: 12,
        summary: '单轮排查登录接口 [含方括号] 换行\n多空白   细节确认',
      },
      {
        fromTurn: 13,
        toTurn: 14,
        summary: '修复构建脚本配置',
        companion: '用户分享了桌面布局优化打卡',
      },
      {
        fromTurn: 20,
        toTurn: 26,
        summary: 'T20..26 完成存储层重构并补齐单元测试；T22 发来报错截图 err-403.png 显示 403 拦截',
      },
      {
        fromTurn: 30,
        toTurn: 35,
        summary: '完成缓存清理与性能基准对比，全部指标达标',
        companion: '今晚节奏很稳继续冲刺',
      },
    ]

    // Same-turn multi-image picks distinct high-scoring clauses in order
    const s10_0 = resolveTurnImageSummary(mainSpans, 10, null, 0)
    const s10_1 = resolveTurnImageSummary(mainSpans, 10, null, 1)
    assert.ok(s10_0.includes('顶部导航栏溢出'), `expected first image clause, got: ${s10_0}`)
    assert.ok(s10_1.includes('底部弹窗被遮挡'), `expected second image clause, got: ${s10_1}`)
    assert.notEqual(s10_0, s10_1)

    // Cross-turn anti-misbinding: T11 MUST NOT pick T10 image clauses (-60 excluded)
    const s11 = resolveTurnImageSummary(mainSpans, 11, null, 0)
    assert.ok(s11.includes('修复 CSS 样式'), `T11 must bind its own clause, got: ${s11}`)
    assert.equal(s11.includes('顶部导航栏'), false, 'T11 must never steal T10 image summary')

    // Single-turn narrow fallback + bracket conversion + whitespace collapse
    const s12 = resolveTurnImageSummary(mainSpans, 12, null, 0)
    assert.equal(s12, '单轮排查登录接口 (含方括号) 换行 多空白 细节确认')
    assert.equal(s12.includes('['), false)
    assert.equal(s12.includes(']'), false)

    // Narrow 2-turn span without image words falls back to companion
    const s13 = resolveTurnImageSummary(mainSpans, 13, null, 0)
    assert.ok(s13.includes('桌面布局'), `expected companion fallback, got: ${s13}`)

    // Wide span: T22 matches exact filename + T22 + image clue; T24 stays silent (T22 excluded, T20..26 has no clue/narrow anchor)
    const s22 = resolveTurnImageSummary(mainSpans, 22, { fileName: 'err-403.png' }, 0)
    assert.ok(s22.includes('err-403.png'), `expected filename hit on T22, got: ${s22}`)
    const s24 = resolveTurnImageSummary(mainSpans, 24, null, 0)
    assert.equal(s24, '', 'Wide span without turn anchor or image clue must return empty string')

    // Wide span with neither image words nor turn anchors (even with companion) returns empty string
    assert.equal(resolveTurnImageSummary(mainSpans, 32, null, 0), '')

    // Emoji-safe <= 960 code-point truncation (500 emoji code points & ~320-char real Chinese description stay intact; 1000 truncates safely)
    const midEmoji = '🎉'.repeat(500)
    assert.equal(Array.from(midEmoji).length, 500)
    assert.equal(resolveTurnImageSummary([{ fromTurn: 48, toTurn: 48, summary: midEmoji }], 48, null, 0), midEmoji)

    const realCnDesc = '深夜书桌实拍画面，暖黄台灯从左侧斜照在胡桃木桌面上，正中央摆着一台银灰色笔记本电脑，屏幕停留在终端调试界面与深色代码编辑器分屏视图，右侧紧挨着一把客制化浅灰机械键盘和一只陶瓷马克杯，杯口飘起淡淡热气，键盘上方放着正在充电的智能手机与一副降噪耳机，背景是微暗的书架与挂满便签的洞洞板，整体光影柔和层次分明，桌面右下角还能看到一本摊开的方格手账本与黑色签字笔，镜头略微俯拍构图稳重，暗部细节干净没有明显噪点，屏幕上的绿色测试通过标识和顶部状态栏时间清晰可辨，窗外隐约透出城市高楼的零星灯光与薄雾夜色，营造出安静专注的极客深夜赶工氛围，画面色彩偏暖但屏幕冷白光形成自然对比，桌沿摆放的迷你多肉盆栽和亚克力立牌为整张照片增添了一抹清新的翠绿色点缀，细节完整自然'
    assert.ok(Array.from(realCnDesc).length >= 310 && Array.from(realCnDesc).length <= 340, `realCnDesc length=${Array.from(realCnDesc).length}`)
    const realCnRes = resolveTurnImageSummary([{ fromTurn: 49, toTurn: 49, summary: realCnDesc }], 49, null, 0)
    assert.equal(realCnRes, realCnDesc)
    assert.equal(realCnRes.includes('…'), false)

    const longEmoji = '🎉'.repeat(1000)
    const trunc = resolveTurnImageSummary([{ fromTurn: 50, toTurn: 50, summary: longEmoji }], 50, null, 0)
    assert.ok(Array.from(trunc).length <= 960, `truncated length=${Array.from(trunc).length}`)
    assert.equal(Array.from(trunc).length, 960)
    assert.ok(trunc.endsWith('…'))
    assert.equal(trunc, `${'🎉'.repeat(959)}…`)

    // formatImageBlockForRecall places description first, original path / attachment second
    const withPath = formatImageBlockForRecall(
      { type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX}`, mediaType: 'image/png' } },
      { dshHome: root, mainSpans, turn: 10, imageIndexInTurn: 0 },
    )
    assert.equal(withPath, `[图片摘要: ${s10_0} | 原图: ${shardedPath} (image/png)]`)

    const withoutPath = formatImageBlockForRecall(
      { type: 'image', attachment: { attachmentId: 'sha256:0000000000000000000000000000000000000000000000000000000000000000', mediaType: 'image/jpeg' } },
      { dshHome: root, mainSpans, turn: 10, imageIndexInTurn: 1 },
    )
    assert.equal(withoutPath, `[图片摘要: ${s10_1} | 图片附件 (image/jpeg)]`)

    // Attachment without mediaType also avoids fabricating 原图:
    const withoutPathNoMedia = formatImageBlockForRecall(
      { type: 'image', attachment: { attachmentId: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' } },
      { dshHome: root, mainSpans, turn: 10, imageIndexInTurn: 0 },
    )
    assert.equal(withoutPathNoMedia, `[图片摘要: ${s10_0} | 图片附件]`)

    // Wide span silence leaves original placeholder untouched
    const noSummary = formatImageBlockForRecall(
      { type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX}`, mediaType: 'image/png' } },
      { dshHome: root, mainSpans, turn: 32, imageIndexInTurn: 0 },
    )
    assert.equal(noSummary, `[图片: ${shardedPath} (image/png)]`)
  } finally {
    cleanup()
  }
})

test('3. executeRecall (@turn/@span/@archive/@index) restores image paths + inline summaries with lazy getMainSpans', () => {
  const { root, cleanup } = makeTempHome('todo14-recall-e2e-')
  try {
    const img1Path = writeObject(root, `${REAL_HEX.slice(0, 2)}/${REAL_HEX}`)
    const img2Path = writeObject(root, `${REAL_HEX_2.slice(0, 2)}/${REAL_HEX_2}`)
    const baseTime = Date.parse('2026-12-08T01:00:00.000Z')
    const events = [
      { seq: 0, type: 'session/created', time: baseTime, header: { id: 'sess-img-recall' } },
      // Turn 1: two images (user/message + tool/result)
      { seq: 1, type: 'turn/start', time: baseTime + 1000, data: { turn: 1 } },
      {
        seq: 2,
        type: 'user/message',
        surfaceOp: 'append',
        time: baseTime + 2000,
        data: {
          source: { kind: 'human' },
          content: [
            { type: 'text', text: '看看这两张图' },
            { type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX}`, mediaType: 'image/png' } },
          ],
        },
      },
      {
        seq: 3,
        type: 'tool/result',
        surfaceOp: 'append',
        time: baseTime + 3000,
        data: {
          turn: 1,
          message: {
            role: 'tool',
            source: { callId: 'call-read-img-1' },
            content: [
              { type: 'text', text: 'read_image ok' },
              { type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX_2}`, mediaType: 'image/webp' } },
            ],
          },
        },
      },
      {
        seq: 4,
        type: 'assistant/message',
        surfaceOp: 'append',
        time: baseTime + 4000,
        data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已分析两张截图。' }] } },
      },
      { seq: 5, type: 'turn/end', time: baseTime + 5000, data: { turn: 1 } },
      // Checkpoint covering Turn 1
      {
        seq: 6,
        type: 'user/message',
        surfaceOp: { op: 'replace', start: 2, end: 4 },
        sourceEventSeqs: [2, 3, 4],
        time: baseTime + 6000,
        data: {
          source: { kind: 'compact-checkpoint', plugin: 'compact' },
          content: [{ type: 'text', text: '[Compact turns:1 topics:ui] 排查前端两张截图 [recall: @span:S2-4 turns:1]' }],
        },
      },
      // Turn 2: pure text (NO images)
      { seq: 7, type: 'turn/start', time: baseTime + 7000, data: { turn: 2 } },
      {
        seq: 8,
        type: 'user/message',
        surfaceOp: 'append',
        time: baseTime + 8000,
        data: { source: { kind: 'human' }, content: [{ type: 'text', text: '纯文本讨论路由' }] },
      },
      {
        seq: 9,
        type: 'assistant/message',
        surfaceOp: 'append',
        time: baseTime + 9000,
        data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '纯文本回复确认。' }] } },
      },
      { seq: 10, type: 'turn/end', time: baseTime + 10000, data: { turn: 2 } },
    ]
    const session = {
      id: 'sess-img-recall',
      header: { id: 'sess-img-recall' },
      events,
      surface: { nodes: [6, 8, 9], replaceGeneration: 1 },
      snapshotEvents() { return events },
    }
    const spans = [
      { fromTurn: 1, toTurn: 1, summary: 'T1 第一张截图展示顶部导航错位；T1 第二张截图展示控制台 502 报错' },
      { fromTurn: 2, toTurn: 2, summary: 'T2 纯文本讨论路由配置' },
    ]

    // Pure text turn MUST NOT invoke lazy getMainSpans (0 extra disk reads)
    let loadCalls = 0
    const getMainSpans = () => { loadCalls += 1; return spans }
    const textOnly = executeRecall(session, { target: '@turn:2' }, {
      parentRecallApplied: true,
      compactConfig: { dshHome: root, getMainSpans },
    })
    assert.equal(loadCalls, 0, 'Turn without images must not invoke getMainSpans')
    assert.ok(textOnly.text.includes('纯文本讨论路由'))

    // Image turn via @turn:1 invokes getMainSpans exactly ONCE and resolves BOTH distinct image summaries
    const turnRes = executeRecall(session, { target: '@turn:1' }, {
      parentRecallApplied: true,
      compactConfig: { dshHome: root, getMainSpans },
    })
    assert.equal(loadCalls, 1, 'Multiple images in one recall must load mainSpans at most once')
    assert.equal(turnRes.text.includes('[image]'), false, 'Bare [image] placeholder must never appear')
    assert.ok(turnRes.text.includes(`[图片摘要: T1 第一张截图展示顶部导航错位 | 原图: ${img1Path} (image/png)]`), turnRes.text)
    assert.ok(turnRes.text.includes(`[图片摘要: T1 第二张截图展示控制台 502 报错 | 原图: ${img2Path} (image/webp)]`), turnRes.text)

    // @span:S2-4 recall
    const spanRes = executeRecall(session, { target: '@span:S2-4' }, {
      parentRecallApplied: true,
      compactConfig: { dshHome: root, mainSpans: spans },
    })
    assert.ok(spanRes.text.includes(`[图片摘要: T1 第一张截图展示顶部导航错位 | 原图: ${img1Path} (image/png)]`), spanRes.text)
    assert.ok(spanRes.text.includes(`[图片摘要: T1 第二张截图展示控制台 502 报错 | 原图: ${img2Path} (image/webp)]`), spanRes.text)

    // @archive: recall (archive-scan.js#eventBody) must NOT drop image blocks
    const archiveRes = executeRecall(session, { target: '@archive:S2-4' }, {
      parentRecallApplied: true,
      compactConfig: { dshHome: root, mainSpans: spans, archiveRetrieval: true },
    })
    assert.ok(archiveRes.text.includes(`[图片摘要: T1 第一张截图展示顶部导航错位 | 原图: ${img1Path} (image/png)]`), archiveRes.text)
    assert.ok(archiveRes.text.includes(`[图片摘要: T1 第二张截图展示控制台 502 报错 | 原图: ${img2Path} (image/webp)]`), archiveRes.text)

    // @index history search can match on resolved image path & summary
    const indexRes = executeHistorySearch(session, { query: '控制台 502 报错' }, {
      compactConfig: { dshHome: root, mainSpans: spans },
    })
    assert.ok(indexRes.text.includes(img2Path), indexRes.text)

    // 2-arg extractEventText legacy call stays compatible and never throws
    const legacyOut = extractEventText(events[2], new Map())
    assert.equal(legacyOut.includes('[image]'), false)
    assert.ok(legacyOut.includes('[图片'))
  } finally {
    cleanup()
  }
})

test('4. recall-cli#foldHeaders & multi-frame Zstd preserve non-empty lineage fields', () => {
  // Unit assertions for all 4 lineage fields
  const folded = foldHeaders([
    {
      seq: 0,
      type: 'session/created',
      header: {
        id: 'sess-child',
        parentSession: 'sess-parent-a',
        parentSessionId: 'sess-parent-a',
        parentId: 'sess-parent-a',
        rootSessionId: 'sess-root-a',
      },
    },
    {
      seq: 1,
      type: 'request/header',
      data: {
        header: {
          id: 'sess-child',
          parentSession: null,
          parentSessionId: '',
          parentId: '   ',
          rootSessionId: null,
          title: 'updated-title',
        },
      },
    },
  ])
  assert.equal(folded.parentSession, 'sess-parent-a')
  assert.equal(folded.parentSessionId, 'sess-parent-a')
  assert.equal(folded.parentId, 'sess-parent-a')
  assert.equal(folded.rootSessionId, 'sess-root-a')
  assert.equal(folded.title, 'updated-title')

  // Empty -> non-empty AND non-empty -> new non-empty updates still work
  const updated = foldHeaders([
    { seq: 0, header: { parentSession: '', parentSessionId: null, rootSessionId: 'root-1' } },
    { seq: 1, data: { header: { parentSession: 'parent-1', parentSessionId: 'parent-1', rootSessionId: 'root-2' } } },
  ])
  assert.equal(updated.parentSession, 'parent-1')
  assert.equal(updated.parentSessionId, 'parent-1')
  assert.equal(updated.rootSessionId, 'root-2')

  // Multi-frame Zstd on-disk ancestor walk via loadAncestorChain
  const { root, cleanup } = makeTempHome('todo14-recall-cli-zstd-')
  try {
    const parentId = 'sess-parent-zstd-1'
    const childId = 'sess-child-zstd-1'
    const parentDir = join(root, 'sessions', 'proj-zstd', parentId)
    const childDir = join(root, 'sessions', 'proj-zstd', childId)
    mkdirSync(parentDir, { recursive: true })
    mkdirSync(childDir, { recursive: true })

    const parentEvs = [
      { seq: 0, type: 'session/created', header: { id: parentId } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { turn: 1, content: [{ type: 'text', text: 'parent turn 1' }] } },
    ]
    writeFileSync(
      join(parentDir, 'session.jsonl.zstd'),
      zstdCompressSync(Buffer.from(parentEvs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')),
    )

    const frame1 = zstdCompressSync(Buffer.from(JSON.stringify({
      seq: 0,
      type: 'session/created',
      header: { id: childId, parentSession: parentId, parentSessionId: parentId, rootSessionId: parentId },
    }) + '\n', 'utf8'))
    const frame2 = zstdCompressSync(Buffer.from(JSON.stringify({
      seq: 1,
      type: 'request/header',
      data: { header: { id: childId, parentSession: null, parentSessionId: '', rootSessionId: '' } },
    }) + '\n', 'utf8'))
    writeFileSync(join(childDir, 'session.jsonl.zstd'), Buffer.concat([frame1, frame2]))

    const chain = loadAncestorChain(root, childId)
    assert.ok(chain.child, 'child session must load')
    assert.equal(chain.child.header.parentSession, parentId)
    assert.equal(chain.child.header.parentSessionId, parentId)
    assert.equal(chain.child.header.rootSessionId, parentId)
    assert.ok(chain.sessions.has(parentId), 'ancestor chain must reach parent session across multi-frame Zstd')
  } finally {
    cleanup()
  }
})

test('5. Regression: dual-track T943 scoring, numbered multi-turn split, non-string lineage guard & multi-element tool/result', () => {
  const { root, cleanup } = makeTempHome('todo14-regression-')
  try {
    const img1Path = writeObject(root, `${REAL_HEX.slice(0, 2)}/${REAL_HEX}`)
    const img2Path = writeObject(root, `${REAL_HEX_2.slice(0, 2)}/${REAL_HEX_2}`)

    // (a) Dual-track T943: image clue (+55) beats pure [T943] engineering clause (+40), and strips leading track prefix
    const dualTrackSpans = [
      {
        fromTurn: 943,
        toTurn: 943,
        summary: '【工程】1. [T943] 排查压缩状态机与日志清理 | 【陪伴/互动】用户分享调试桌面的实拍打卡',
      },
      {
        fromTurn: 944,
        toTurn: 944,
        summary: '【工程】1. [T944] 调整缓存阈值；实拍真机界面 gallery-944 展示边框异常',
      },
      {
        fromTurn: 945,
        toTurn: 945,
        summary: '【工程】命中目标 hero-shot.bin 渲染异常 | 【陪伴/互动】T945 顺手晒照留念',
      },
      {
        fromTurn: 1133,
        toTurn: 1137,
        summary: '【工程】1. [T1133..1135 排查路由与缓存] 2. [T1136 优化提示词模板] 3. [T1137 真机排障] 上传手机截图 uploaded_media_1137 显示底部裁切 4. [T1137 完成回归验证]',
      },
    ]

    const s943 = resolveTurnImageSummary(dualTrackSpans, 943, null, 0)
    assert.equal(s943, '用户分享调试桌面的实拍打卡', `T943 must pick companion photo clause without track prefix, got: ${s943}`)
    assert.equal(s943.includes('【陪伴'), false)
    assert.equal(s943.includes('【工程】'), false)

    // Same-track (no companion +10): image clue (+55) still strictly beats pure [T944] (+40)
    const s944 = resolveTurnImageSummary(dualTrackSpans, 944, null, 0)
    assert.equal(s944, '实拍真机界面 gallery-944 展示边框异常', `T944 image clue must beat pure [T944], got: ${s944}`)

    // Explicit tier order: hasFileHit (score 100) MUST still beat hasImageClue + hasExactTurnHit + fromCompanion (score 105)
    const s945 = resolveTurnImageSummary(dualTrackSpans, 945, { fileName: 'hero-shot.bin' }, 0)
    assert.equal(s945, '命中目标 hero-shot.bin 渲染异常', `hasFileHit must outrank hasImageClue, got: ${s945}`)

    // All newly added IMAGE_CLUE_RE tokens beat pure [T<n>] engineering clause
    for (const token of ['晒照', '发照', '实拍', '传照', '贴照', '相片', 'uploaded_media_01', 'gallery-01']) {
      const sp = [{ fromTurn: 950, toTurn: 950, summary: `【工程】1. [T950] 排查工程脚本；现场记录 ${token} 细节` }]
      const picked = resolveTurnImageSummary(sp, 950, null, 0)
      assert.equal(picked, `现场记录 ${token} 细节`, `Clue token ${token} must outrank pure [T950], got: ${picked}`)
    }

    // (b) Numbered multi-turn split: 1. [T1133..1135] ... 2. [T1136] ... 3. [T1137] ...截图... 4. [T1137]
    const s1137 = resolveTurnImageSummary(dualTrackSpans, 1137, null, 0)
    assert.equal(s1137, '3. (T1137 真机排障) 上传手机截图 uploaded_media_1137 显示底部裁切', `T1137 must isolate item 3, got: ${s1137}`)
    assert.equal(s1137.includes('T1133'), false)
    assert.equal(s1137.includes('T1136'), false)
    assert.equal(s1137.includes('完成回归验证'), false)

    const s1136 = resolveTurnImageSummary(dualTrackSpans, 1136, null, 0)
    assert.equal(s1136, '2. (T1136 优化提示词模板)', `T1136 must isolate item 2 without leaking T1137 screenshot, got: ${s1136}`)

    const s1134 = resolveTurnImageSummary(dualTrackSpans, 1134, null, 0)
    assert.equal(s1134, '1. (T1133..1135 排查路由与缓存)', `T1134 must isolate item 1 without 【工程】 prefix, got: ${s1134}`)

    // (c) foldHeaders protects non-empty lineage IDs against non-string dirty values (false / 0 / {} / [])
    const dirtyFolded = foldHeaders([
      {
        seq: 0,
        type: 'session/created',
        header: {
          id: 'sess-dirty-child',
          parentSession: 'sess-p-orig',
          parentSessionId: 'sess-p-orig',
          parentId: 'sess-p-orig',
          rootSessionId: 'sess-r-orig',
        },
      },
      {
        seq: 1,
        type: 'request/header',
        data: {
          header: {
            parentSession: false,
            parentSessionId: 0,
            parentId: {},
            rootSessionId: [],
          },
        },
      },
      {
        seq: 2,
        type: 'request/header',
        data: {
          header: {
            parentSession: 42,
            parentSessionId: true,
            parentId: null,
            rootSessionId: '   ',
          },
        },
      },
    ])
    assert.equal(dirtyFolded.parentSession, 'sess-p-orig')
    assert.equal(dirtyFolded.parentSessionId, 'sess-p-orig')
    assert.equal(dirtyFolded.parentId, 'sess-p-orig')
    assert.equal(dirtyFolded.rootSessionId, 'sess-r-orig')

    // (d) archive-scan.js flattens ALL mc elements in multi-element tool/result (mc[1+] images are NOT dropped)
    const baseTime = Date.parse('2026-12-08T03:00:00.000Z')
    const multiEvents = [
      { seq: 0, type: 'session/created', time: baseTime, header: { id: 'sess-multi-mc' } },
      { seq: 1, type: 'turn/start', time: baseTime + 1000, data: { turn: 1137 } },
      {
        seq: 2,
        type: 'tool/result',
        surfaceOp: 'append',
        time: baseTime + 2000,
        data: {
          turn: 1137,
          message: {
            role: 'tool',
            source: { callId: 'call-multi-1' },
            content: [
              { type: 'tool-result', content: [{ type: 'text', text: 'mc0-text-payload' }] },
              { type: 'tool-result', content: [{ type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX}`, mediaType: 'image/png' } }] },
              { type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX_2}`, mediaType: 'image/webp' } },
            ],
          },
        },
      },
      {
        seq: 3,
        type: 'assistant/message',
        surfaceOp: 'append',
        time: baseTime + 3000,
        data: { turn: 1137, message: { role: 'assistant', content: [{ type: 'text', text: '已读取多元素 tool/result 图片。' }] } },
      },
      { seq: 4, type: 'turn/end', time: baseTime + 4000, data: { turn: 1137 } },
      {
        seq: 5,
        type: 'user/message',
        surfaceOp: { op: 'replace', start: 2, end: 3 },
        sourceEventSeqs: [2, 3],
        time: baseTime + 5000,
        data: {
          source: { kind: 'compact-checkpoint', plugin: 'compact' },
          content: [{ type: 'text', text: '[Compact turns:1137 topics:ui] 多元素工具提图 [recall: @span:S2-3 turns:1137]' }],
        },
      },
    ]
    const multiSession = {
      id: 'sess-multi-mc',
      header: { id: 'sess-multi-mc' },
      events: multiEvents,
      surface: { nodes: [5], replaceGeneration: 1 },
      snapshotEvents() { return multiEvents },
    }
    const multiArchive = executeRecall(multiSession, { target: '@archive:S2-3' }, {
      parentRecallApplied: true,
      compactConfig: { dshHome: root, mainSpans: dualTrackSpans, archiveRetrieval: true },
    })
    assert.ok(multiArchive.text.includes('mc0-text-payload'), multiArchive.text)
    assert.ok(
      multiArchive.text.includes(`[图片摘要: 3. (T1137 真机排障) 上传手机截图 uploaded_media_1137 显示底部裁切 | 原图: ${img1Path} (image/png)]`),
      multiArchive.text,
    )
    assert.ok(
      multiArchive.text.includes(`[图片摘要: 4. (T1137 完成回归验证) | 原图: ${img2Path} (image/webp)]`),
      multiArchive.text,
    )

    // (e) @turn: / @span: full mode also flattens multi-element tool/result (index.js#extractEventText parity)
    const multiTurn = executeRecall(multiSession, { target: '@turn:1137' }, {
      parentRecallApplied: true,
      compactConfig: { dshHome: root, mainSpans: dualTrackSpans },
    })
    assert.ok(multiTurn.text.includes('mc0-text-payload'), multiTurn.text)
    assert.ok(
      multiTurn.text.includes(`[图片摘要: 3. (T1137 真机排障) 上传手机截图 uploaded_media_1137 显示底部裁切 | 原图: ${img1Path} (image/png)]`),
      multiTurn.text,
    )
    assert.ok(
      multiTurn.text.includes(`[图片摘要: 4. (T1137 完成回归验证) | 原图: ${img2Path} (image/webp)]`),
      multiTurn.text,
    )

    const multiSpan = executeRecall(multiSession, { target: '@span:S2-3' }, {
      parentRecallApplied: true,
      compactConfig: { dshHome: root, mainSpans: dualTrackSpans },
    })
    assert.ok(multiSpan.text.includes('mc0-text-payload'), multiSpan.text)
    assert.ok(
      multiSpan.text.includes(`[图片摘要: 3. (T1137 真机排障) 上传手机截图 uploaded_media_1137 显示底部裁切 | 原图: ${img1Path} (image/png)]`),
      multiSpan.text,
    )
    assert.ok(
      multiSpan.text.includes(`[图片摘要: 4. (T1137 完成回归验证) | 原图: ${img2Path} (image/webp)]`),
      multiSpan.text,
    )
  } finally {
    cleanup()
  }
})

test('6. Round-2 fixes: inline bullet T748 + path folding/prefix strip, no duplicate clamp on extra images, real DSH type:"session" multi-frame Zstd', () => {
  const { root, cleanup } = makeTempHome('todo14-round2-')
  try {
    const img1Path = writeObject(root, `${REAL_HEX.slice(0, 2)}/${REAL_HEX}`)
    const img2Path = writeObject(root, `${REAL_HEX_2.slice(0, 2)}/${REAL_HEX_2}`)

    // (a) Single-line bullet split (` - \`T748\` ...`) + long Windows/POSIX path folding + leading redundant intro strip
    const dualTrackSpans = [
      {
        fromTurn: 747,
        toTurn: 749,
        summary: '【陪伴/互动】- `T747` 聊日常话题 - `T748` [图片: C:/Users/example/.agent/brain/demo-1234/sample_img_748.jpg]（sample_img_748.jpg：一只橘猫窝在机械键盘旁打盹，阳光洒满桌面） - `T749` 晚安互道早睡',
      },
      {
        fromTurn: 750,
        toTurn: 750,
        summary: '/Users/example/studio/outputs/gallery-750.png：公园长椅与夕阳剪影构图测试',
      },
      {
        fromTurn: 751,
        toTurn: 751,
        summary: 'foo.jpg：短文',
      },
      {
        fromTurn: 752,
        toTurn: 752,
        summary: 'T752 晒照展示 C:/Users/example/workspace/sample_img_752.webp 界面配色清爽',
      },
    ]

    const s748 = resolveTurnImageSummary(dualTrackSpans, 748, null, 0)
    assert.equal(s748, '一只橘猫窝在机械键盘旁打盹，阳光洒满桌面', `T748 visual description must start at char 1, got: ${s748}`)
    assert.equal(s748.includes('C:/Users'), false)
    assert.equal(s748.includes('sample_img_748'), false)

    const formatted748 = formatImageBlockForRecall(
      { type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX}`, mediaType: 'image/png' } },
      { dshHome: root, mainSpans: dualTrackSpans, turn: 748, imageIndexInTurn: 0 },
    )
    assert.equal(formatted748, `[图片摘要: 一只橘猫窝在机械键盘旁打盹，阳光洒满桌面 | 原图: ${img1Path} (image/png)]`)

    const s750 = resolveTurnImageSummary(dualTrackSpans, 750, null, 0)
    assert.equal(s750, '公园长椅与夕阳剪影构图测试', `POSIX path + filename colon must strip cleanly, got: ${s750}`)

    // Body < 4 chars after colon MUST NOT be stripped
    const s751 = resolveTurnImageSummary(dualTrackSpans, 751, null, 0)
    assert.equal(s751, 'foo.jpg：短文', `Short <4 char body must stay intact, got: ${s751}`)

    // Mid-sentence absolute path folds to basename without losing surrounding context
    const s752 = resolveTurnImageSummary(dualTrackSpans, 752, null, 0)
    assert.equal(s752, 'T752 晒照展示 sample_img_752.webp 界面配色清爽', `Embedded path must fold to basename, got: ${s752}`)

    // Must not harm `3. (T1137 ...) 用户上传...`
    const s1137Keep = resolveTurnImageSummary(
      [{ fromTurn: 1137, toTurn: 1137, summary: '3. [T1137 复现] 用户上传手机截图展示顶部裁切' }],
      1137,
      null,
      0,
    )
    assert.equal(s1137Keep, '3. (T1137 复现) 用户上传手机截图展示顶部裁切')

    // (b) Same-turn multi-image anti-duplicate clamp (P2):
    //     2 images with 1 summary clause -> img 0 gets summary, img 1 returns '' (no duplicate!)
    const oneClauseSpans = [
      { fromTurn: 800, toTurn: 800, summary: 'T800 贴图展示单张终端报错详情' },
      { fromTurn: 801, toTurn: 802, summary: '调整构建配置', companion: '今晚进度推进很顺利' },
      { fromTurn: 803, toTurn: 803, summary: '单轮纯文字记录无图片线索' },
      { fromTurn: 804, toTurn: 804, summary: 'T804 贴图1：第一张图说明；T804 贴图2：第二张图说明' },
    ]
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 800, null, 0), 'T800 贴图展示单张终端报错详情')
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 800, null, 1), '', 'eligible: 2nd image with only 1 clause must return empty string')
    assert.equal(
      formatImageBlockForRecall(
        { type: 'image', attachment: { attachmentId: `sha256:${REAL_HEX_2}`, mediaType: 'image/webp' } },
        { dshHome: root, mainSpans: oneClauseSpans, turn: 800, imageIndexInTurn: 1 },
      ),
      `[图片: ${img2Path} (image/webp)]`,
    )
    // companionFallback: 2nd image with only 1 companion clause returns ''
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 801, null, 0), '今晚进度推进很顺利')
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 801, null, 1), '', 'companionFallback: 2nd image with 1 clause must return empty string')
    // single-turn nonExcludedSummary: 2nd image with only 1 clause returns ''
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 803, null, 0), '单轮纯文字记录无图片线索')
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 803, null, 1), '', 'nonExcludedSummary: 2nd image with 1 clause must return empty string')
    // 2 images with 2 clauses -> both get distinct summaries, 3rd returns ''
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 804, null, 0), 'T804 贴图1：第一张图说明')
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 804, null, 1), 'T804 贴图2：第二张图说明')
    assert.equal(resolveTurnImageSummary(oneClauseSpans, 804, null, 2), '')

    // (c) Real DSH multi-frame Zstd: line 1 is top-level type:"session" (NO seq) with parentSession,
    //     line 2 is seq:0 event (must NOT overwrite header & must keep events[0] === seq:0),
    //     frame 2 has top-level type:"session" with empty/null parentSession.
    const parentId = 'sess-real-parent-1'
    const childId = 'sess-real-child-1'
    const parentDir = join(root, 'sessions', 'proj-real', parentId)
    const childDir = join(root, 'sessions', 'proj-real', childId)
    mkdirSync(parentDir, { recursive: true })
    mkdirSync(childDir, { recursive: true })

    const parentLines = [
      JSON.stringify({ type: 'session', id: parentId, cwd: 'C:/ws/proj' }),
      JSON.stringify({ seq: 0, type: 'turn/start', data: { turn: 1 } }),
      JSON.stringify({ seq: 1, type: 'user/message', surfaceOp: 'append', data: { turn: 1, content: [{ type: 'text', text: 'real parent turn 1' }] } }),
    ].join('\n') + '\n'
    writeFileSync(join(parentDir, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(parentLines, 'utf8')))

    const childFrame1Lines = [
      JSON.stringify({ type: 'session', id: childId, parentSession: parentId, rootSessionId: parentId, cwd: 'C:/ws/proj', config: { secret: 'drop-me' } }),
      JSON.stringify({ seq: 0, type: 'turn/start', data: { turn: 1 } }),
      JSON.stringify({ seq: 1, type: 'user/message', surfaceOp: 'append', data: { turn: 1, content: [{ type: 'text', text: 'real child turn 1' }] } }),
    ].join('\n') + '\n'
    const childFrame2Lines = [
      JSON.stringify({ type: 'session', id: childId, parentSession: null, rootSessionId: '' }),
      JSON.stringify({ seq: 2, type: 'request/header', data: { header: { parentSession: '', title: 'after-frame2' } } }),
    ].join('\n') + '\n'
    const zstdBytes = Buffer.concat([
      zstdCompressSync(Buffer.from(childFrame1Lines, 'utf8')),
      zstdCompressSync(Buffer.from(childFrame2Lines, 'utf8')),
    ])
    writeFileSync(join(childDir, 'session.jsonl.zstd'), zstdBytes)

    const decoded = decodeSessionBytes(zstdBytes, true)
    assert.equal(decoded[0]?.seq, 0, 'seq:0 event must stay at events[0] with zero index shift')
    assert.equal(decoded[0]?.type, 'turn/start')
    assert.equal(decoded[1]?.seq, 1)
    assert.equal(decoded[2]?.seq, 2)
    assert.equal(Object.keys(decoded).includes('_headerEvents'), false, '_headerEvents must be non-enumerable')
    const folded = foldHeaders(decoded)
    assert.equal(folded.parentSession, parentId)
    assert.equal(folded.rootSessionId, parentId)
    assert.equal(folded.cwd, 'C:/ws/proj')
    assert.equal(folded.title, 'after-frame2')
    assert.equal(folded.type, undefined, 'session skip keys must not leak into header')
    assert.equal(folded.config, undefined, 'config must never leak into header')

    const sessObj = sessionFromEvents(childId, decoded)
    assert.equal(sessObj.header.parentSession, parentId)

    const chain = loadAncestorChain(root, childId)
    assert.ok(chain.child, 'real child session must load')
    assert.equal(chain.child.header.parentSession, parentId)
    assert.ok(chain.sessions.has(parentId), 'ancestor chain must reach parent session from real top-level type:"session" Zstd')
  } finally {
    cleanup()
  }
})
