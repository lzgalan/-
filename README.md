[jxjyedu-helper.README.md](https://github.com/user-attachments/files/36991898/jxjyedu-helper.README.md)# -# jxjyedu 课程倍速 + 自动连播 + 进度同步脚本 v2.0.0

适用站点：`https://www.jxjyedu.org.cn/static/mycourse.html`（我的课程）→ 点击课程后打开的 **`/static/study.html?id=...` 课程播放页**。

> 主文件：[jxjyedu-helper.user.js](./jxjyedu-helper.user.js)

## 本版改动（对应“最高 2 倍速 + 同步进度”）

1. **倍速上限改为 2x**
   - 面板档位：`1x / 1.25x / 1.5x / 2x`，自定义输入框范围 `0.25 ~ 2`。
   - 旧版本保存在 `localStorage` 中的 3x/4x/8x 等值，加载时统一降回 `2x` 并改写存储值。
2. **学习时长 `studylong` 与视频进度同步**
   - 站点原来 `counter()` 在播放时每 1000ms 执行 `studylong++`，它按真实时间 1x 累计；倍速后视频前进了 N 秒，`studylong` 却只 +1，导致服务端返回的进度百分比只有视频进度的约 1/N（如 4x 下视频 30% 时显示 7%）。
   - 脚本在页面上下文把站点的 `counter()` 置为空操作（同时清掉已启动的 `counterHandler` 定时器），由脚本按**视频实际前进的秒数**把整数秒累加到站点的 `window.studylong`：
     - 1.5x：每 2.00s 实际时间视频前进 3.00s → `studylong` 累计约 +3；
     - 2x：每 2.20s 实际时间视频前进 4.40s → `studylong` 累计约 +4；
     - 用户用原生控件拖进度条造成的跳变不计入学习时长，暂停期间不计入。
   - 仍使用站点原有的 `/wx/mp/CourseStudy` 接口和原有 30 秒心跳，字段 `position`、`duration`、`course_token` 不改，只把 `studylong` 改成与视频前进一致的秒数；单次心跳最大约 2x 倍速下的 30 秒累计（约 60 秒），不会一下子补满整章。
3. **播完先同步到 100%，再切下一章**
   - `@run-at document-start` + 页面主上下文执行：脚本临时包装了站点的 `playChapter`，并在临近结尾/`ended` 时先挡住站点自带的“播完立即 `$('#chapter'+c).click()`”逻辑。
   - 视频 `ended` 时：先把最后不足一次 tick 的视频时长补记到 `studylong` → 主动调用站点的 `save()` → 等待 `/wx/mp/CourseStudy` 返回并把服务端 `result.progress` 写入 `#progress{章节}`；
   - 只有当前章节显示进度达到 **100%** 才调用原始 `playChapter` 切到下一章；最后一章则停留在结束画面并显示“全部章节播放完毕（共N章）”。
   - 若因取整/心跳边界返回 99% 等，脚本会按缺口小幅补一次（单次不超过该章时长的 2%，最多 4 次）；若仍不到 100%，**不会自动切章**，面板提示“本章未达 100%，未自动切章”，避免出现之前“视频看完但记录没满就切走”的问题。
   - 为避免与站点 30 秒周期心跳/手动调用撞车，脚本包装了 `XMLHttpRequest` 跟踪 `/wx/mp/CourseStudy` 是否在途，等待空闲后再主动 flush，不会重复并发上报同一批时长。
4. **其余原有能力保留**
   - 自动播放；自动播放被浏览器拦截时静音起播，用户点击/按键后恢复声音。
   - 站点/浏览器原因造成的暂停自动恢复；用户主动点击/按键暂停不强行续播。
   - 切课、换源、刷新后倍速保持；面板可收起；`自动连播：开/关`；`下一章 ›` 手动跳过；面板状态实时显示（播放中/缓冲中/已手动暂停/已播完正在同步进度并切换下一章/全部章节播放完毕等）。

## 实现要点

- 接管 `HTMLMediaElement.prototype.playbackRate`（仅针对 `video#video`）：忽略站点每秒的 `video.playbackRate = 1` 复位，并兜底监听 `ratechange`。
- 接管 `HTMLMediaElement.prototype.currentTime` setter：拦截站点 `counter()` 在 `time > 2 || time < 0` 时的向后回退赋值（`target < real - 0.25`），正常断点续播/向前 seek/浏览器原生控件拖动不受影响。
- 设置键：localStorage `jxjy_helper_rate_v1`、`jxjy_helper_auto_v1`。
- 主要 DOM：`#video`、`.catalog .catalog_text`、`.catalog_text .title.active`、`#progress{serial}`。

## 安装与使用

1. 浏览器（Chrome / Edge / Mac 对应版本；Safari 用支持用户脚本的扩展）安装 Tampermonkey（或 Violentmonkey）。
2. 扩展 → 添加新脚本 → 粘贴 [jxjyedu-helper.user.js](./jxjyedu-helper.user.js) 全文 → 保存。
3. 打开 `https://www.jxjyedu.org.cn/static/mycourse.html`，登录后点击课程进入播放页，右下角出现“课程播放助手”面板。
4. 默认以 2x 自动播放；可点 1x / 1.25x / 1.5x / 2x 或输入自定义倍速（>2 会被限制为 2）。

## 可用性测试结果（v2.0.0）

测试方式：本机 Chrome（headless）+ Puppeteer，加载**站点真实 `study.html`、jquery/common.js 等静态资源**，请求拦截模拟登录后的 `/wx/mp/Course` 目录接口，以及按“进度 = floor(该章累计 studylong / 视频时长 × 100%)”计算 `progress` 的 `/wx/mp/CourseStudy` 模拟服务端；视频为真实 MP4（52.208s，服务端 `duration=floor=52`，支持 Range）。脚本在主世界 document-start 注入（等价 Tampermonkey `@grant none`）。

**结果：39 项断言全部通过，页面无 JS 异常。**

| 测试项 | 实测结果 |
|---|---|
| 旧 8x 设置迁移 | localStorage 中的 8 被限制并改写为 2，实际媒体倍速 2x |
| 倍速档位/上限 | 按钮仅 1 / 1.25 / 1.5 / 2，输入框 max=2；输入 8 回车后被限制为 2x |
| 1.5x | 2.00s 实际前进 3.00s（1.50x）；`studylong` 增量 3s，与视频前进一致 |
| 2x | 2.20s 实际前进 4.40s（2.00x）；`studylong` 增量 4s，与视频前进一致 |
| 站点 counter | 被停用；多次心跳/计时周期后真实倍速仍为 2x，无回退 |
| 自动播放/暂停恢复 | 正常；程序暂停 1.3s 内自动恢复 |
| 用户手动暂停 | 保持暂停并提示“已手动暂停”；再播放后恢复自动续播 |
| 第 1 章播完 | 自动 flush 后 `progress1=100%` 才切到第 2 章；第 2 章立即自动播放且倍速 2x |
| 第 2 章播完 | `progress2=100%` 才切到第 3 章并自动播放 |
| 第 3 章播完 | 停在最后一章，`progress3=100%`，三章进度全部 100%，面板显示“全部章节播放完毕（共 3 章）” |
| 心跳数据 | 模拟服务端共收到 7 笔：`ch1:+50s(pos52,96%) → +2s(pos52,100%)`；`ch2:+51s(pos52,98%) → +2s(pos52,100%)`；`ch3:+7s(pos8,13%) → +44s(pos52,98%) → +2s(pos52,100%)`；单次最大 51s（≤70s 限制），累计计入 `{ch1:52s,ch2:53s,ch3:53s}` 未大幅超过视频时长 |
| 自动连播开关 | 可关/开，状态同步 |
| 有声自动播放被拦截（桩模拟 `NotAllowedError`） | 自动静音起播并提示；点击页面后 `muted=false` 恢复声音并继续播放 |

### 测试范围与风险说明

- 以上为未登录状态下的自动化测试：`/wx/mp/Course` 与 `/wx/mp/CourseStudy` 为**模拟接口**，`progress` 的计算公式是按线上前端字段和截图数据反推的；未使用真实账号验证服务端是否完全按该公式计算，也未验证服务端是否对 2x 累计的 `studylong` 有额外校验。
- 本方案已把风险压低：最高 2x、`studylong` 与 `position` 同步增长、单次心跳增量符合 2x 下 30 秒累计、不一次性补满、不额外并发调用、不改 `course_token`/不改 `position`。
- 若真实服务端仍返回异常（如 `code>0` 弹窗、关闭页面、进度不更新），应立即停止使用；本脚本在进度不到 100% 时不会自动切章并会在面板提示。
- 本脚本只针对 `study.html` 的 HTML5 `video#video`；Mac Chrome/Edge/Firefox + Tampermonkey/Violentmonkey 逻辑通用，但测试环境为 Windows Chrome headless。
