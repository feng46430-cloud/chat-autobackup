import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cab = require('../index.js');

function installMockContext({
    characterId = 0,
    groupId = null,
    chatId = '2026-09-01@12h00m00s',
    cardName = '星野光',
    userName = 'UserA',
    chat = [],
    chatMetadata = { integrity: 'sha256-demo' },
    extSettings = {},
} = {}) {
    const context = {
        characterId,
        groupId,
        characters: [{ name: cardName, avatar: 'card.png' }],
        groups: groupId ? [{ id: groupId, name: cardName }] : [],
        name1: userName,
        name2: cardName,
        chat,
        chatMetadata,
        extensionSettings: {
            [cab.MODULE_NAME]: {
                ...cab.DEFAULT_SETTINGS,
                counters: {},
                ...extSettings,
            },
        },
        getCurrentChatId: () => chatId,
        saveSettingsDebounced: () => {},
    };
    globalThis.SillyTavern = { getContext: () => context };
    return context;
}

function makeMessages(count, hiddenPredicate = () => false) {
    const list = [];
    for (let i = 0; i < count; i += 1) {
        const isSys = Boolean(hiddenPredicate(i));
        list.push({
            name: isSys ? 'System' : (i % 2 === 0 ? '星野光' : 'UserA'),
            is_user: !isSys && i % 2 === 1,
            is_system: isSys,
            send_date: i === 0 ? '2026-09-01T08:30:00.000Z' : `2026-09-01T09:${String(i % 60).padStart(2, '0')}:00.000Z`,
            mes: `Message #${i}`,
        });
    }
    return list;
}

// ============================================================================
// 1. Filename Sanitization & Boundary Safety (4 tests)
// ============================================================================

test('safeFileName strips Windows illegal path characters while preserving CJK', () => {
    assert.equal(cab.safeFileName('星野光: <第1章/序幕>?*"|'), '星野光_ _第1章_序幕_____');
});

test('safeFileName collapses spaces, replaces control chars, and strips leading/trailing dots', () => {
    assert.equal(cab.safeFileName('  ...Character   Alpha\r\n\tBeta...  '), 'Character Alpha___Beta');
});

test('safeFileName falls back to unnamed on empty or dot-only inputs', () => {
    assert.equal(cab.safeFileName(''), 'unnamed');
    assert.equal(cab.safeFileName('....'), 'unnamed');
    assert.equal(cab.safeFileName(null), 'unnamed');
});

test('safeFileName enforces 80-char max length', () => {
    const longName = '甲'.repeat(120);
    assert.equal(cab.safeFileName(longName).length, 80);
});

// ============================================================================
// 2. mesid Floor Alignment, Hidden System Floors & Key Isolation (4 tests)
// ============================================================================

test('countHidden counts only messages with truthy is_system', () => {
    const chat = makeMessages(10, (i) => i === 2 || i === 5 || i === 9);
    assert.equal(cab.countHidden(chat), 3);
    assert.equal(cab.countHidden(null), 0);
});

test('currentIdentity aligns floor with SillyTavern mesid (chat.length - 1) including hidden floors', () => {
    // 51 messages (#0 .. #50), even if 20 of them are is_system MVU state blocks -> floor is #50
    const chat = makeMessages(51, (i) => i >= 30);
    installMockContext({ chat });
    const id = cab.currentIdentity();
    assert.equal(id.total, 51);
    assert.equal(id.hidden, 21);
    assert.equal(id.floor, 50);
    assert.equal(id.key, 'char:0:2026-09-01@12h00m00s');
});

test('currentIdentity applies configurable floorOffset calibration and clamps at 0', () => {
    const chat = makeMessages(51);
    installMockContext({ chat, extSettings: { floorOffset: -2 } });
    assert.equal(cab.currentIdentity().floor, 48);

    installMockContext({ chat: makeMessages(2), extSettings: { floorOffset: -10 } });
    assert.equal(cab.currentIdentity().floor, 0);
});

test('currentIdentity isolates group chat keys from single-character keys', () => {
    const chat = makeMessages(12);
    installMockContext({ groupId: 'grp-42', cardName: '四人小队', chat });
    const id = cab.currentIdentity();
    assert.equal(id.isGroup, true);
    assert.equal(id.key, 'group:grp-42:2026-09-01@12h00m00s');
    assert.equal(id.cardName, '四人小队');
});

// ============================================================================
// 3. Exact Snapshot Slicing & swallowHidden Hard Cap (4 tests)
// ============================================================================

test('sliceEnd defaults to exact [0, target+1) without swallowing trailing hidden floors', () => {
    // 300 messages where #51..#299 are all MVU hidden floors
    const chat = makeMessages(300, (i) => i > 50);
    installMockContext({ chat, extSettings: { swallowHidden: 0 } });
    const res = cab.sliceEnd(chat, 50);
    assert.deepEqual(res, { end: 51, swallowed: 0 });
});

test('sliceEnd swallows up to configured swallowHidden and stops at next visible floor', () => {
    // #51, #52 hidden; #53 visible
    const chat = makeMessages(60, (i) => i === 51 || i === 52);
    installMockContext({ chat, extSettings: { swallowHidden: 10 } });
    const res = cab.sliceEnd(chat, 50);
    assert.deepEqual(res, { end: 53, swallowed: 2 });
});

test('sliceEnd enforces hard cap of 50 even if swallowHidden is configured to 999', () => {
    const chat = makeMessages(400, (i) => i > 50);
    installMockContext({ chat, extSettings: { swallowHidden: 999 } });
    const res = cab.sliceEnd(chat, 50);
    assert.deepEqual(res, { end: 101, swallowed: 50 });
});

test('sliceEnd handles empty message array safely', () => {
    installMockContext({ chat: [] });
    assert.deepEqual(cab.sliceEnd([], 50), { end: 0, swallowed: 0 });
});

// ============================================================================
// 4. Baseline Initialization, Triggering, Rollback & Backfill Segments (5 tests)
// ============================================================================

test('shouldExport aligns first-seen mature chat baseline to floor multiple without immediate burst', () => {
    const chat = makeMessages(439); // floor #438
    const ctx = installMockContext({ chat, extSettings: { interval: 50 } });
    const id = cab.currentIdentity();
    assert.equal(cab.shouldExport(id), false);
    assert.equal(ctx.extensionSettings[cab.MODULE_NAME].counters[id.key].lastFloor, 400);
});

test('shouldExport triggers only after advancing >= interval floors from baseline', () => {
    const ctx = installMockContext({ chat: makeMessages(439), extSettings: { interval: 50 } });
    cab.shouldExport(cab.currentIdentity()); // initializes lastFloor = 400

    ctx.chat = makeMessages(450); // floor #449
    assert.equal(cab.shouldExport(cab.currentIdentity()), false);

    ctx.chat = makeMessages(451); // floor #450
    assert.equal(cab.shouldExport(cab.currentIdentity()), true);
});

test('shouldExport resets baseline downward when user deletes floors (chat rollback)', () => {
    const ctx = installMockContext({ chat: makeMessages(439), extSettings: { interval: 50 } });
    const id0 = cab.currentIdentity();
    cab.shouldExport(id0); // lastFloor = 400
    ctx.extensionSettings[cab.MODULE_NAME].counters[id0.key].exports = 2;

    // User deletes messages back to floor #360
    ctx.chat = makeMessages(361);
    const idRollback = cab.currentIdentity();
    assert.equal(cab.shouldExport(idRollback), false);
    assert.equal(ctx.extensionSettings[cab.MODULE_NAME].counters[idRollback.key].lastFloor, 360);
});

test('pendingSegments computes exact un-backfilled milestone floors', () => {
    const ctx = installMockContext({ chat: makeMessages(439), extSettings: { interval: 50 } });
    const id = cab.currentIdentity(); // floor #438
    assert.deepEqual(cab.pendingSegments(id), [50, 100, 150, 200, 250, 300, 350, 400]);

    // After backfilling up to #300, only [350, 400] remain
    ctx.extensionSettings[cab.MODULE_NAME].counters[id.key].backfilledFloor = 300;
    assert.deepEqual(cab.pendingSegments(id), [350, 400]);
});

test('formatSegments summarizes short and long segment arrays cleanly', () => {
    assert.equal(cab.formatSegments([]), '无');
    assert.equal(cab.formatSegments([50, 100, 150]), '50 / 100 / 150');
    assert.equal(
        cab.formatSegments([50, 100, 150, 200, 250, 300, 350, 400], 5),
        '50 / 100 / 150 … 350 / 400（共 8 段）',
    );
});

// ============================================================================
// 5. Folder Hierarchy, Date Slugs & Milestone Filenames (3 tests)
// ============================================================================

test('buildFileName formats directory and browser-download filenames accurately', () => {
    installMockContext({
        cardName: '星野光',
        userName: 'UserA',
        chatId: '2026-09-01@chat1',
        chat: makeMessages(51),
        extSettings: { downloadIncludeChat: true },
    });
    const id = cab.currentIdentity();
    assert.equal(cab.buildFileName(id, 'jsonl', false, 50), '星野光——UserA——50.jsonl');
    assert.equal(cab.buildFileName(id, 'jsonl', true, 50), '星野光——2026-09-01@chat1——UserA——50.jsonl');
});

test('chatCreatedDateSlug parses first-message ISO timestamp and falls back to chatId date', () => {
    installMockContext({ chat: makeMessages(5) });
    assert.equal(cab.chatCreatedDateSlug(cab.currentIdentity()), '2026.9.1');

    // Fallback to chatId when chat[0].send_date is missing
    installMockContext({ chat: [{ mes: 'hi' }], chatId: '2026-11-05@20h10m' });
    assert.equal(cab.chatCreatedDateSlug(cab.currentIdentity()), '2026.11.5');
});

test('backupPathSegments respects card_chat, card, chat, and none folderDepth modes', () => {
    const ctx = installMockContext({ cardName: '星野光', chat: makeMessages(5) });
    const id = cab.currentIdentity();
    assert.deepEqual(cab.backupPathSegments(id), ['星野光', '星野光.2026.9.1']);

    ctx.extensionSettings[cab.MODULE_NAME].folderDepth = 'card';
    assert.deepEqual(cab.backupPathSegments(id), ['星野光']);

    ctx.extensionSettings[cab.MODULE_NAME].folderDepth = 'none';
    assert.deepEqual(cab.backupPathSegments(id), []);
});

// ============================================================================
// 6. v1.1.4 JSONL Metadata Header Round-Trip & TXT Rendering (2 tests)
// ============================================================================

test('serializeLocalChat jsonl prepends metadata header so #50 slice survives ST import data.shift() as 51 messages', () => {
    const chat = makeMessages(80);
    installMockContext({
        cardName: '星野光',
        userName: 'UserA',
        chat,
        chatMetadata: { note_prompt: 'keep-alive' },
        extSettings: { swallowHidden: 0 },
    });
    const id = cab.currentIdentity();
    const rawJsonl = cab.serializeLocalChat('jsonl', 50, id);
    const lines = rawJsonl.trimEnd().split('\n');

    // 1 header line + 51 messages (#0 .. #50) = 52 lines total
    assert.equal(lines.length, 52);

    const header = JSON.parse(lines[0]);
    assert.equal(header.user_name, 'UserA');
    assert.equal(header.character_name, '星野光');
    assert.deepEqual(header.chat_metadata, { note_prompt: 'keep-alive' });

    // Simulate SillyTavern /api/chats/import + load data.shift()
    const imported = lines.map((line) => JSON.parse(line));
    imported.shift();
    assert.equal(imported.length, 51);
    assert.equal(imported[0].mes, 'Message #0');
    assert.equal(imported[50].mes, 'Message #50');
});

test('serializeLocalChat txt filters out is_system floors and prefers extra.display_text', () => {
    const chat = [
        { name: '星野光', is_system: false, mes: 'raw opening', extra: { display_text: 'rendered opening' } },
        { name: 'System', is_system: true, mes: '<UpdateVariable>secret</UpdateVariable>' },
        { name: 'UserA', is_system: false, mes: 'player reply' },
    ];
    installMockContext({ chat });
    const txt = cab.serializeLocalChat('txt', null, cab.currentIdentity());
    assert.equal(txt, '星野光: rendered opening\n\nUserA: player reply\n');
});
