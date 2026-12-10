# Multi-Harness Hub 发布与维护

源码由 GitHub 仓库 `La5zY/multi-harness-hub` 维护。两个扩展商店使用同一扩展 ID `open-harness.multi-harness-hub`。移交维护时分别核对 GitHub 仓库写入权限、Microsoft 发布者权限和 Open VSX 命名空间权限。保留 `package.json` 的 `publisher` 和 `name`，现有用户才能沿用原来的更新渠道。[源码仓库](https://github.com/La5zY/multi-harness-hub)

## 首次上架

- **安装入口**　在 VS Code 左侧「扩展」搜索 `@id:open-harness.multi-harness-hub` 可查看已上架的 Microsoft 版本。也可到 GitHub Releases 下载 `.vsix`，在 VS Code「扩展 → ⋯ → 从 VSIX 安装」中选中该文件。[下载 VSIX](https://github.com/La5zY/multi-harness-hub/releases/latest)
- **Microsoft Marketplace**　在发布者后台创建或选择 `open-harness`，由有权限的成员操作。手动首发可选择 **New extension → Visual Studio Code**，上传构建产物中的 VSIX。使用 GitHub Actions 自动发布时，可在后台建立 Trusted Publishing 策略，GitHub owner 填 `La5zY`、repository 填 `multi-harness-hub`、workflow 文件名填 `publish-marketplace.yml`。工作流通过 OIDC 获取短期凭据；采用有效 PAT 发布时可选配 `VSCE_PAT`。手动上传成功后，同版本只需补发 Open VSX。[发布者后台](https://marketplace.visualstudio.com/manage) · [Microsoft 发布说明](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)
- **Open VSX**　用 GitHub 账户登录 Open VSX，关联 Eclipse 账户，由发布者阅读并签署 Publisher Agreement，然后创建 Access Token。首次发布前确认命名空间 `open-harness`：若尚未创建，在设置好本地环境变量 `OVSX_PAT` 后运行 `npx ovsx create-namespace open-harness`；若已有命名空间，请现有所有者添加发布账户。将令牌存为仓库 secret `OVSX_PAT` 后即可通过工作流首发。需要验证发布者身份时，可另行申请命名空间所有权。[Open VSX 发布说明](https://github.com/eclipse-openvsx/openvsx/wiki/Publishing-Extensions) · [命名空间权限](https://github.com/eclipse-openvsx/openvsx/wiki/Namespace-Access)
- **轮换令牌**　在相应发布平台生成新令牌，到仓库 **Settings → Secrets and variables → Actions → Repository secrets** 更新同名 secret，验证发布成功后撤销旧令牌。仓库或工作流改名时同步更新 OIDC 策略。[仓库 Actions Secrets](https://github.com/La5zY/multi-harness-hub/settings/secrets/actions)

如需使用 `VSCE_PAT`，在 Azure DevOps 的 **User settings → Personal access tokens → New Token** 中选择适用于 Marketplace 的组织范围和 **Marketplace → Manage** 权限。微软发布者账户须有 `open-harness` 的发布权限。Open VSX 使用独立令牌，可在签署协议后到 **Settings → Access Tokens → Generate New Token** 创建，再保存到对应的 GitHub Actions secret。[Microsoft 令牌说明](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) · [Open VSX 账户与协议](https://open-vsx.org/user-settings/profile) · [Open VSX Access Tokens](https://open-vsx.org/user-settings/tokens)

## 每次发版

1. 从当前 `main` 准备发布提交。更新 `package.json` 的 `version` 和 `CHANGELOG.md` 的版本、日期、用户可见变化；检查中英文 README 中带版本号的安装示例。
2. 运行 `npm test` 和 `npm run package:marketplace`，从 `dist/` 取本次版本的 VSIX，用 `code --install-extension <VSIX路径> --force` 试装。提交并合入 `main`。面向 `main` 的 PR 和推送会运行测试、打包、校验并上传 Actions 构建产物 `release-vsix`。
3. 两个商店均已就绪时，在已验证的发布提交上创建并推送标签。标签必须与清单版本完全对应，例如版本 `2.0.1` 对应 `git tag v2.0.1`、`git push origin v2.0.1`。推送标签会触发两个商店发布。单独补发时在工作流页面选择 **Run workflow**，选中该版本的标签，再选择 `marketplace` 或 `open-vsx`；选择 `both` 会向两家发布。[发布工作流](https://github.com/La5zY/multi-harness-hub/actions/workflows/publish-marketplace.yml)
4. 核对两个商店页面显示的版本、发行者、图标和说明。面向用户提供公开 VSIX 时，从标签对应的 Actions 运行下载并解压 `release-vsix`，对照构建日志中的 SHA-256，再为已有标签创建 GitHub Release。例如将该包放在当前目录后运行 `gh release create v2.0.1 ./multi-harness-hub-2.0.1.vsix --verify-tag --generate-notes`。将示例中的版本替换为实际版本。[GitHub Releases](https://github.com/La5zY/multi-harness-hub/releases) · [Marketplace 条目](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) · [Open VSX 条目](https://open-vsx.org/extension/open-harness/multi-harness-hub)

## 失败与修复

在 **Actions → Package and publish extension** 打开本次运行，核对提交、标签、构建日志及各商店任务结果。构建失败先修复测试或版本标签；认证失败检查对应商店的发布权限、secret 或 OIDC 策略。若只有一家失败，先核对该商店是否已经收录本版本，再用 **Re-run failed jobs** 重试失败任务，或从同一标签手动选择缺失的商店发布。[工作流运行记录](https://github.com/La5zY/multi-harness-hub/actions/workflows/publish-marketplace.yml)

已上架版本出现回归时，恢复正常实现或还原问题提交，提升补丁版本，在更新日志写明修复，再按上述流程发布新版本。用户即可通过正常更新渠道获得修复。
