<p align="center">
  <img src="assets/flaretune-logo-rounded.svg" alt="FlareTune" width="88" height="88">
</p>

<h1 align="center">FlareTune Manager</h1>

<p align="center">
  <strong>重型管理留在本地，站点依然轻盈。</strong><br>
  为你的 FlareTune 实例打造的跨平台本地管理与运维工具，支持 Windows、macOS 与 Linux。
</p>

<p align="center">
  <a href="https://flaretune.arcinks.com/docs/manager/"><strong>使用文档</strong></a> ·
  <a href="https://flaretune.arcinks.com/">访问官网</a> ·
  <a href="https://github.com/arctan303/FlareTune">服务端主仓库</a> ·
  <a href="#快速开始">快速开始</a>
</p>

<p align="center">
  <a href="https://github.com/arctan303/FlareTune-Manager/releases"><img src="https://img.shields.io/github/v/release/arctan303/FlareTune-Manager?style=flat-square&color=111113" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/Node.js-22.18%2B%20%7C%2024.11%2B-339933?style=flat-square" alt="Node.js">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-111113?style=flat-square" alt="Platforms">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111113?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  简体中文 · <a href="README.en.md">English</a>
</p>

---

## 专为本地重型管理设计

- **多源曲库治理与歌词批处理。** 在本机面板统一管理本地与实例启用的第三方音源曲目、歌手与专辑，支持跨页总歌手合并与写真维护、本地音频/封面替换、内置试听、歌词工作台、批量刮词与翻译，以及 CSV/JSON 导出。
- **本地批量入库与响度补算。** 扫描本地文件夹、自动查重并在入库前批量编辑标签；配合本机 FFmpeg 计算 EBU R128 响度，100 MB 以内经 Worker 上传，更大文件配置 R2 密钥后自动直传。
- **独立本机 AI 批处理。** 可在本机配置 OpenAI 兼容接口、Gemini 或 Ollama，绕开 Worker 执行时长限制，承担大曲库自动语种打标与批量歌词翻译，也支持按需调用实例 AI。
- **备份、回滚与存储巡检。** 可选接入 Cloudflare 凭据池后，支持导出兼容 FTS5 的 D1 `.sql` 本机备份、手动执行迁移 SQL、查看并一键回滚 Worker 历史版本，以及 D1/R2 存储一致性巡检、缺失三方封面恢复与孤儿文件清理。

## 快速开始

需要 Node.js `^22.18.0` 或 `>=24.11.0`；如需计算响度，请安装 [FFmpeg](https://ffmpeg.org/) 并加入 `PATH`（或通过 `FLARETUNE_FFMPEG` 指定路径）。

1. 启动本地管理服务（默认仅监听 `127.0.0.1` 并自动打开浏览器）：

   ```bash
   npx flaretune-manager
   ```

   如需长期使用，也可全局安装：

   ```bash
   npm install -g flaretune-manager
   flaretune-manager
   ```

2. 在打开的页面输入你的 FlareTune 实例地址与管理员账号登录（密码可保存至本机系统凭据库）。
3. 即可开始整理曲库与批量入库；如需 D1 备份、Worker 回滚、存储巡检或 `>100 MB` 直传，再在「设置 → Cloudflare 凭据池」按需补充 Cloudflare 凭据。

> 完整的 Cloudflare API Token 权限配置、CLI 命令、功能说明与安全模型，请参阅官网文档 [FlareTune Manager 指南](https://flaretune.arcinks.com/docs/manager/)。

## 本地开发

```bash
npm install
npm run dev   # 启动本地服务（不自动打开浏览器）
npm test      # 运行测试
```

## 参与与许可

[使用文档](https://flaretune.arcinks.com/docs/manager/) · [官网](https://flaretune.arcinks.com/) · [服务端主仓库](https://github.com/arctan303/FlareTune) · [Android 客户端](https://github.com/arctan303/FlareTune-Client) · [问题反馈](https://github.com/arctan303/FlareTune-Manager/issues)

`main` 是唯一长期分支，欢迎通过临时分支提交 Pull Request。

原创代码和文档采用 [MIT](LICENSE) 协议。品牌图标见主仓库 [素材许可](https://github.com/arctan303/FlareTune/blob/main/ASSETS.md)。
