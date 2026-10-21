import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_TERMS, containsBlockedTerm, isChannelBlocked, BLOCK_REASON } from "../safety";

test("包含全部必需的词条", () => {
  for (const t of ["初中", "高中", "小学", "学生", "女高", "中学", "JK", "校服", "萝莉", "少萝", "幼", "未成年", "童", "少女", "loli", "lolita", "teen", "underage", "schoolgirl", "小女孩"])
    assert.ok(BLOCKED_TERMS.includes(t), t);
  assert.ok(Object.isFrozen(BLOCKED_TERMS));
  assert.equal(BLOCK_REASON, "涉及未成年人，不支持同步");
});
test("每个词条都能命中，且不区分大小写", () => {
  for (const t of BLOCKED_TERMS) {
    assert.ok(containsBlockedTerm(`abc ${t} xyz`), t);
    assert.ok(containsBlockedTerm(t.toUpperCase()), t + " upper");
    assert.ok(containsBlockedTerm(t.toLowerCase()), t + " lower");
  }
  assert.ok(containsBlockedTerm("SchoolGirl video"));
  assert.ok(containsBlockedTerm("ＪＫ")); // 全角
  assert.ok(containsBlockedTerm("Teenager"));
});
test("频道标题或用户名", () => {
  assert.ok(isChannelBlocked("校服写真", ""));
  assert.ok(isChannelBlocked("Demo", "teen_demo"));
  assert.ok(isChannelBlocked("x", "LOLI_x"));
  assert.ok(!isChannelBlocked("电影精选", "movies_cn"));
  assert.ok(!isChannelBlocked("", null));
});
test("消息：说明、文字或文件名任一命中", () => {
  assert.ok(containsBlockedTerm("普通说明", "", "初中生.mp4"));
  assert.ok(containsBlockedTerm(undefined, "相册说明 未成年", "a.mp4"));
  assert.ok(!containsBlockedTerm("风景 4K", "", "nature.mp4"));
});
