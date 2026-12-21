const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  listPatrolSchedules,
  upsertPatrolSchedule,
  togglePatrolSchedule,
  runPatrolNow,
  deletePatrolSchedule,
} = require('./patrol-manager');

test('patrol-manager: 离线读写巡检计划（新建/修改时段/启停/删除）且离线执行一次给出明确提示', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cda-patrol-mgr-'));
  const offlineSupervisor = { status: 'stopped' };
  try {
    const initList = await listPatrolSchedules(dir, offlineSupervisor);
    assert.equal(initList.ok, true);
    assert.equal(initList.live, false);
    assert.deepEqual(initList.schedules, []);

    // 新建一条带自定义工作时段的群巡检计划
    const created = await upsertPatrolSchedule(dir, offlineSupervisor, {
      channel: 'weaver-oa',
      chatId: '1796363260900000259',
      chatType: 'group',
      agentId: 'oa-bot',
      enabled: true,
      intervalMin: 15,
      allDay: false,
      workStart: '10:00',
      workEnd: '19:00',
      weekdaysOnly: true,
      extraArgs: '仅关注 OORS',
    });
    assert.equal(created.ok, true);
    assert.equal(created.schedules.length, 1);
    assert.equal(created.item.intervalMin, 15);
    assert.equal(created.item.workStart, '10:00');
    assert.equal(created.item.workEnd, '19:00');
    assert.match(created.item.windowDesc, /工作日 10:00–19:00/);
    assert.ok(created.item.nextRunAt > Date.now());

    const key = created.item.key;

    // 停止定时巡检
    const stopped = await togglePatrolSchedule(dir, offlineSupervisor, { key, enabled: false });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.item.enabled, false);
    assert.equal(stopped.item.nextRunAt, 0);

    // 离线执行单次巡检应清晰提示先启动核心
    const runRes = await runPatrolNow(dir, offlineSupervisor, { key });
    assert.equal(runRes.ok, false);
    assert.equal(runRes.code, 'CORE_NOT_RUNNING');
    assert.match(runRes.error, /启动后台服务/);

    // 删除巡检计划
    const delRes = await deletePatrolSchedule(dir, offlineSupervisor, { key });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.schedules.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
