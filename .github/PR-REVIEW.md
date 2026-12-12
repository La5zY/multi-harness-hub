# PR 自动审查

目标分支为 `main` 的 PR 有两项独立检查。

| 入口 | 检查范围 | 查看结果 |
| --- | --- | --- |
| CodeQL static review | GitHub 官方 JavaScript/TypeScript 跨文件静态分析，使用 security-and-quality 规则 | PR 的 Checks 和仓库 Security → Code scanning |
| Astra PR review | 使用 `gpt-6.3-astra` 审查该 PR 改动、调用方及回归风险 | PR 的 Conversation 中带提交 SHA 的标准 COMMENT Review，以及 Actions 中的运行记录 |

CodeQL 在推送到 main 时也会建立基线。公开仓库使用标准 GitHub-hosted runner。Astra 的模型访问和计费归配置密钥所属的 OpenAI 项目。

## 开通和重试

缺少密钥时，工作流摘要标明尚未配置并跳过模型和发表评论两个任务。CodeQL 继续运行。保存凭据后，下次 PR 事件即自动开始托管审查。

1. 仓库管理员在 Settings → Secrets and variables → Actions → New repository secret 中保存 `OPENAI_API_KEY`。该 API 项目需要能调用 `gpt-6.3-astra`。请在 OpenAI 项目内管理模型权限、用量和预算。
2. 仓库 Settings → Actions → Policies 中的 `Astra PR review events` 仅允许 `.github/workflows/astra-pr-review.yml` 使用 `pull_request_target` 和 `workflow_dispatch`。变更该文件名时应同步更新这条策略。将两个工作流合入默认分支。Astra 在 PR 新建、重开、新增提交、转为可审查时运行。来自 fork 的 PR 也会触发，外部贡献者更新 PR 会产生模型调用。
3. 对开通前已存在的 PR 或已轮换密钥的失败运行，从 Actions → Astra PR review → Run workflow 选择 `main`，填写 PR 编号。CLI 等价操作为 `gh workflow run astra-pr-review.yml --ref main -f pr_number=5`。
4. 指定模型无权限、超时、空结果、提交过期或发布权限不足，均应查看对应失败步骤。新提交会发起新审查。两套工作流的触发器和配置分别维护在同目录的 `workflows/astra-pr-review.yml` 与 `workflows/codeql-review.yml`。

## 权限与适用范围

Astra 使用目标分支的工作流，只检出可信的基准提交。它从 GitHub 的 PR 引用抓取 Git 对象，并核对基准和目标 SHA。模型通过只读 Git 命令查看差异和关联文件。PR 的脚本、依赖、代理指令和配置都作为待审数据。运行器使用 drop-sudo 和只读沙箱，模型步骤只有仓库与 PR 读取权限。独立发布任务复核 PR 状态及提交，把最终意见绑定至对应 SHA。Review 类型为 COMMENT，维护者仍负责合并决定。主分支的强制合并条件可在 Settings → Rules → Rulesets 中管理。

模型输出是静态阅读意见。测试、真实工作台验收和发版由各自的工作流执行。Astra 的提交校验与发评论是两次 GitHub API 操作，如果刚好在其间推入新提交，评论仍绑定到已经审查的旧 SHA，可在 PR 时间线查看归属。
