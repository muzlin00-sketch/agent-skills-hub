# 同类 Bug 类别清单（可对号入座）

> 领域：dev　权威等级：process（案例补充；现行类别枚举以技能为准）
> 用途：处理一个缺陷时，先按症状归到类别、再拿 checklist 全库扩散同类根因。案例来自业务平台项目（JavaScript / Vue、DOM / contenteditable 与前后端数据同步），供其它项目按实际代码契约类比。
> 来源：旧布局 `knowledge/engineering/bug-class-catalog.md`（2026-11-28 迁入本目录）；源自已并入 [architecture-first](../../../skills/architecture-first/SKILL.md) 的 same-class-root-fix 技能资料。
> 边界：现行缺陷模式枚举见 architecture-first 的「缺陷与同类根因」一节；本页保留每类的典型表现与扩散 checklist，不另立一套类别命名。不依赖特定主机或部署环境。

把"症状"归到"类别"，再按类别去全库扩散。下面是已经踩过的类别与其典型表现。

## 1. API 调用契约不一致
- 典型：函数签名要求必填参 `serialize(el)`，但调用方 `syncValue()`/watcher 漏传 → `el` 为 `undefined` → 静默返回旧 model，DOM 已变而 model 不同步。
- **同类扩散checklist**：搜函数定义，`grep` 所有调用点，看有没有"不传参/传错参/顺序错"的沉没调用。凡默认参数能做到的事，就别让调用方负责。

## 2. 处理源不一致（DOM vs 内存 / 前后端各一份）
- 典型：contenteditable 重构期间，`serialize()`(DOM→文本) 只修了序列化路径，`文字 typing → DOM` 与 `renderFromModel(model→DOM)` 两路都能改 DOM，却没统一"DOM 是唯一真相 / model 是唯一真相"的约定判断。
- **同类扩散checklist**：凡"同一数据有两个写入点"，必须明确单一真相源，并让另一个方向从它派生。反例：改 A 忘改 B，行为悄悄分裂。

## 3. 共享可变状态泄漏（模块级 /g 正则、全局单例）
- 典型：模块级 `const RE = /.../g` 被 bar 与 editor 两个实例共享，`lastIndex` 互相污染 → 匹配错乱。人为 reset 不彻底即复发。
- **同类扩散checklist**：`grep` 顶层的 `/g` 正则常量、模块级缓存容器、单例对外可变字段。JS 单线程也挡不住跨调用残留的 lastIndex/游标。局部化/无状态化根治。

## 4. 自引用二次处理（把己方产物再当输入）
- 典型：尽力提升"@token 文本 → chip"的 `normalizeChips` 遍历文本节点时，把"已经是 chip 的内部的文本"又当成待提升文本 → 二次包裹，chip 套 chip（叠双层/变大）。
- **同类扩散checklist**：凡"把文本/节点/对象标准化成结构X"的遍历/正则，都要问"如果输入里已经是X怎么办"——加幂等守卫（`closest('[data-token]')` 就跳过）。不幂等的转换必然在重复触发时产生嵌套。

## 5. 默认吞错（微任务/事件静默失败）
- 典型：`caretOffset` 里 `frag.innerText` 在 DocumentFragment 上是 `undefined` → `undefined.replace` 抛错，但被 `nextTick` 的 Promise 吞掉 → **无任何报错**，面板静默不弹，最难查。
- **同类扩散checklist**：凡"事件回调 / `nextTick` / Promise / requestAnimationFrame"里调 DOM API，考虑是否可能异常被吞。查这类问题不能等 console error——要主动看回调是否真的执行到了目标赋值。

## 6. 双向不同步 / 关闭时丢一致（弹窗、草稿、回放）
- 典型：展开编辑器新开时 `editorText = form.prompt`，关/确认时再写回。若某条路径把值在打开或关闭时写错/漏写，会造成"打开即变大 / 值变"。
- **同类扩散checklist**：双向绑定 + destroy-on-close + confirm/cancel 的弹窗，三条路径(开/确认/取消)复用此同一来源，必须逐条验证保存/丢弃语义一致。

## 7. 高度/尺寸/溢出由"结构"决定却无约束
- 典型：contenteditable 把"换行即撑高"做成天然行为 → 提示词无限变高。
- **同类扩散checklist**：凡由内容数量决定尺寸的 UI（多行输入/列表/容器），都要给定 max + overflow 约定，不要指望"不会太多"。

## 8. 同类枚举/选项/类型散落多份
- 避免手写逐字段、逐 if/else 维护；同类枚举、类型、选项应归并成一份数据源，让动作/功能由注册表生成和派发。
- **同类扩散checklist**：搜有没有"两端各维护一份清单/字符串"（前后端、页面双份）→ 收敛到单一来源。