# Hy3D 多视图临时寄存登记（免费免注册实测）

> 核对时间：2026-12-14（Asia/Shanghai）。本机国内网络匿名上传几何色块测试图实测；**不含任何真实对象链接、密钥或项目素材**。服务条款、限额与可用性会变，使用前复核官方页面日期。

## 1. 为什么多视图必须先寄存

- 官方 Hy3D 3.6：`image_url` 与 `image_base64` 二选一；**多视图模式必须同时传 `image_url`（正视图）**，`multi_view_images[]` 只有 `view_type` 与 `view_image_url`（纯 URL），不接受 base64。→ 正背双图 = 两个公网 HTTPS 直链。
- TokenHub 文档未提供图片上传或临时存储接口；官方示例直接用 COS 地址（`https://cos.ap-guangzhou.myqcloud.com/...`）。
- 平台其他模型文档亦写明 file_url 仅支持公网可达直链、不支持 Base64/Data URI，可佐证这一惯例。
- 案例与参数细节：单图 base64 仅覆盖单视角，无法替代多视图链接。

## 2. 首选：AI SENSE 免费存储接口

官方文档：<https://aisense.no/free-public-api-storage-api-endpoint>；条款：<https://aisense.no/terms>；隐私：<https://aisense.no/privacy>。运营方为挪威 AI SENSE AS，免注册、无 API key。

上传（正、背各一次，每次一张图）：

```bash
curl -s -F "file=@front.png" https://aisenseapi.com/services/v1/storage
```

返回 JSON：`storage_url`（直链）、`sha256_hash`、`bytes`、`expire_datetime`（上传后固定 24 小时）。取回就是对该 `storage_url` 发无鉴权 GET，Content-Type 按字节识别（实测 `image/png`、`image/jpeg`），字节原样返回，SHA-256 与上传一致（不压缩、不转码）。

限制与行为（官方文档 + 实测）：

| 项 | 值 |
| --- | --- |
| 有效期 | 固定 24 小时，到期不可续 |
| 配额 | 每 IP 每天 80MB、5000 请求（所有免费接口共用一个请求计数） |
| 可执行文件 | 按首字节拒收（415） |
| 枚举面 | 无目录、无列表，UUID 不可猜；但**谁拿到链接谁就能读** |
| 删除 | **无手动删除接口**；`/max_downloads/{1-100}` 取满次数后删除（410），属「用完即毁」而非任意时刻删 |
| 日志 | 记录 IP、方法、路径、状态、UA、耗时；本地 14 天、压缩归档约 24 个月 |
| 条款 | 内容归上传者、仅按期限保存；不得存他人个人数据、不得当长期存储；滥用可被删 |

实测（2026-12-14）：512² PNG 5,179B、JPG 15,114B、4.56MB、10.26MB 均上传成功；GET 200 + 正确 `image/*`；连拉 3 次字节一致；HEAD 200 带 ETag；`max_downloads/1` 第二次 GET 返回 410。

**Hy3D 场景不要设 `max_downloads/1`**：抓取端是否先发 HEAD 会否计数未验证，可能提前耗掉唯一额度；保留默认 24h 或留出 3 次以上余量。

## 3. 正背映射

- 正视图 → `image_url`。
- 背视图 → `multi_view_images: [{"view_type": "back", "view_image_url": "<背视图直链>"}]`。
- 两张图分别上传、各用一个 `storage_url`，不要用同一链接顶两个视角。
- 硬限制：两个 URL 都 <10MB、单边 128–5000；`back` 仅 jpg/png；每视角 1 张；除正视图外至少 1 个其他视角。

## 4. 失败处置：失败不重提

- 抓图失败通常表现为任务 `failed` 或提交即被拒。先确认提交有没有拿到 `id`：
  - 已拿到 `id`：用 `--query <taskId>` 续查，确认 `failed` 前不重提（官方无幂等键，盲重提可能重复建任务并扣费）。
  - 未拿到 `id`：先排查链接是否过期、本机网络/代理/DNS，确认没建任务后才补传一次。
- 链接超过 24 小时或已取满下载次数会被删；重新上传换新 URL，不要假设旧链接仍可用。
- 先用小图跑一次低配任务验证「腾讯云能抓到该图床」，确认后再提交正式双图；失败任务通常不计费，但不要当成承诺。

## 5. 授权：每次提交前确认

- 上传图片到第三方与提交 TokenHub 都属于外发：**每次**确认素材允许外发、确认当次计费范围，不因上一轮已同意而默认本轮同意。
- 不把未确认的素材发到临时图床；优先用户已认可的通道或官方 COS。

## 6. 备选与不推荐（同日实测）

| 服务 | 实测结果 | 限制 |
| --- | --- | --- |
| tmpfiles.org | 可匿名上传，1–48h 自动删 | API 只回页面 HTML，原图须从页面取 `/dl/` 链接；该签名链接实测约 4 分钟可用、约 12 分钟失效；无手动删 |
| sto.care | 可匿名上传，3 天 | 直链 Content-Type 为 `application/octet-stream`；无手动删 |
| pomf.lain.la | 直链稳定、字节一致 | 永久公开、无自助删除（仅邮件），不适合角色素材 |
| 腾讯云 COS 预签名 | 同云最稳，可设过期与删除 | 需已开通 COS 并建桶；几 MB 成本≈0；官方示例即 COS |
| 0x0.st、catbox/litterbox、uguu、pixeldrain、file.io、transfer.sh、temp.sh、qu.ax | 关闭上传、被 WAF 拒、改要 API key、站点停运或只回 HTML | 不作为候选 |

## 7. 边界

- 本机（国内网络）可访问 ≠ 腾讯云服务端可抓取；跨云抓取未验证。只能靠一次真实提交（小图、低配）确认。
- 本文件只登记公开官方文档地址，不登记任何实测对象链接；测试对象按各服务期限自动消失。
