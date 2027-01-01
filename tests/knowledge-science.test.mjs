import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({ window: {}, console, setTimeout, clearTimeout, AbortController });
for (const file of ['content-schema.js', 'diancang-data.js', 'knowledge-base.js', 'answer-engine.js']) {
  vm.runInContext(fs.readFileSync(new URL('../js/' + file, import.meta.url), 'utf8'), context);
}
const entries = context.window.KNOWLEDGE_BASE;
const schema = context.HeritageContent;
const scienceTopics = entries.flatMap(entry => (entry.sources || [])
  .filter(source => source.title.startsWith('科普 · '))
  .map(source => ({ name: source.title.slice(5), entry })));

test('collection search and knowledge management use the reviewed exhibit texts and chapter lists', () => {
  vm.runInContext(fs.readFileSync(new URL('../js/data-hometown.js', import.meta.url), 'utf8'), context);
  const chapters = context.window.DIANCANG.chapters;
  const engine = new context.window.AnswerEngine.RulesEngine();
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const chapter of chapters) {
    const name = chapter.title.replace(/"/g, '');
    const result = engine.rank(name + '有哪些内容？').chunks[0];
    const id = chapter.id === 'ch78' ? 'dc-shikehui' : 'dc-index-' + chapter.id;
    assert.equal(result.entry.id, id, name);
    const entry = byId.get(id);
    for (const item of chapter.items) {
      assert.ok(entry.answer.includes(item.name), item.name);
      if (!item.includeInAnswers) continue;
      const record = byId.get(item.id);
      assert.equal(record.title, item.name);
      assert.equal(record.answer, item.text.trim());
      assert.ok(record.sources[0].url.endsWith('?item=' + item.id));
      assert.equal(engine.rank(item.name).chunks[0].entry.id, item.id);
    }
  }
  assert.equal(engine.rank('龙南有哪些文创产品？').chunks[0].entry.id, 'dc-index-ch6');
  assert.match(byId.get('dc-shikehui').answer, /第32届恳亲大会于2023年11月7日至9日/);
  assert.doesNotMatch(JSON.stringify(entries), /落地花鼓|中三弦|头弦|椰胡|黄姜豆腐|四星望月|黄元米果|三及第|非你莫属|重点文保/);
  assert.doesNotMatch(byId.get('dc-index-ch6').answer, /米酒|腐乳/);
  for (const name of ['龙南杨村米酒酿造技艺', '龙南辣腐乳制作技艺']) assert.ok(scienceTopics.some(topic => topic.name === name));
  for (const place of context.window.HOMETOWN.places) {
    const entry = byId.get(place.kind === 'town' ? 'longnan-map-towns' : 'longnan-map-sites');
    assert.ok(entry.answer.includes(place.name), place.name);
  }
  assert.equal(engine.rank('龙南镇在地图哪个分组？').chunks[0].entry.id, 'longnan-map-towns');
  assert.equal(engine.rank('家乡地图的重点资源有哪些？').chunks[0].entry.id, 'longnan-map-sites');
  assert.match(engine.rank('龙南市文保单位有多少？').chunks[0].text, /82处/);
  const levels = engine.rank('科普中的四级非遗').chunks[0].text;
  for (const level of Object.values(schema.kepuLevels)) assert.ok(levels.includes(level));
});

test('published science adds 246 entries and uses 11 existing IDs while preserving the reviewed menu', () => {
  assert.equal(entries.length, 349);
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length);
  assert.ok(!entries.some(entry => entry.id === 'dc-huxingwei'));
  assert.equal(entries.filter(entry => entry.id.startsWith('kb-science-')).length, 246);
  assert.equal(scienceTopics.length, 257);
  assert.equal(new Set(scienceTopics.map(topic => topic.name)).size, 257);
  assert.equal(scienceTopics.filter(topic => !topic.entry.id.startsWith('kb-science-')).length, 11);
  assert.equal(scienceTopics.filter(topic => topic.name.includes('童谣')).length, 41);
  assert.equal(scienceTopics.filter(topic => topic.name === '竹其居围').length, 1);
  for (const { entry } of scienceTopics) {
    assert.ok(entry.answer.trim().length > (entry.title.includes('童谣') ? 35 : 40), entry.title);
    assert.ok(entry.sources.some(source => (source.url || '').startsWith('https://longnankejia.pages.dev/#/science?item=')));
    assert.doesNotMatch(entry.answer.split('科普补充｜').at(-1), /<\/?(?:script|style|p|div|img)\b/i);
  }
});

test('all 257 science subjects retrieve their own knowledge entry using the real rules engine', () => {
  const engine = new context.window.AnswerEngine.RulesEngine();
  for (const { name, entry } of scienceTopics) {
    const ranked = engine.rank('介绍一下' + name);
    assert.ok(ranked.chunks.some(chunk => chunk.entry.id === entry.id), name + ' must retrieve its own source');
  }
});

test('common name variants retrieve the intended entry without inventing another subject', () => {
  const engine = new context.window.AnswerEngine.RulesEngine();
  for (const [query, name] of [['启佑堂', '啟佑堂'], ['擂茶', '龙南擂茶制作技艺'], ['龙南杨村龙舟赛', '杨村龙舟赛']]) {
    const expected = scienceTopics.find(topic => topic.name === name).entry.id;
    assert.ok(engine.rank('介绍一下' + query).chunks.some(chunk => chunk.entry.id === expected), query);
  }
});

test('new builtin knowledge can be edited through the normal schema but cannot collide with custom IDs', () => {
  const entry = entries.find(item => item.id.startsWith('kb-science-'));
  const edited = structuredClone(schema.defaults);
  edited.kbEdited[entry.id] = { ...entry, answer: '合成管理员修订' };
  assert.doesNotThrow(() => schema.validateBundle(edited));
  const duplicate = structuredClone(schema.defaults);
  duplicate.kbCustom.push(entry);
  assert.throws(() => schema.validateBundle(duplicate), /重复或内置 ID/);
});

test('traditional medicine entries retain cultural context without repeating dosage, treatment or manufacturing claims', () => {
  const medicine = scienceTopics.filter(topic => /渡江烫伤药|全鹿膏炮制技艺|客家刮痧|龙南黄精炮制技艺|汶龙王氏跌打药/.test(topic.name));
  assert.equal(medicine.length, 5);
  for (const { entry } of medicine) {
    assert.match(entry.answer, /文化/);
    assert.doesNotMatch(entry.answer, /地榆|大黄|冰片|宰杀|三天三夜|多服久服|无毒/);
  }
});
