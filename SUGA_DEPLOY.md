# 部署到 Suga（免费、无需信用卡）

Suga 免费层：1 个项目、0.5 vCPU / 1GB 内存 / 5GB 存储，常驻容器不休眠，从 GitHub 仓库部署。本项目无需 Dockerfile、无需数据库。

## 准备（已完成）

- 项目已初始化 Git 仓库，代码已暂存（`.env` 因含密钥被排除，不会上传）
- `package.json` 有 `start` 脚本，服务监听 `process.env.PORT` 并绑定 `0.0.0.0`

## 第一步：注册 GitHub

1. 打开 https://github.com/signup 注册（免费）
2. 验证邮箱

## 第二步：把代码推到 GitHub

注册好账号、装好 Git 后，在本机执行（把 `<用户名>` 换成你的）：

```bash
cd C:/Users/ethan/WorkBuddy/2026-12-09-18-13-17/apinator-chat
git remote add origin https://github.com/<用户名>/apinator-chat.git
git commit -m "initial commit"
git branch -M main
git push -u origin main
```

在 GitHub 网页上先创建一个空仓库 `apinator-chat`（不要勾选 README/LICENSE，否则推送会冲突）。推送时弹出的登录框用浏览器登录或 Personal Access Token。

## 第三步：注册 Suga

1. 打开 https://suga.app 注册（免费层无需信用卡），可用 GitHub 账号一键登录
2. 进入控制台 https://dashboard.suga.app

## 第四步：在 Suga 创建项目

1. 点 **New project** → 从 GitHub 仓库列表选 `apinator-chat`（首次会要求安装 Suga GitHub App，授权选中该仓库）
2. 项目名随意，分支选 `main`，构建方式保持 **auto-detect**（Suga 从 `package.json` 识别 Node）
3. 点 **Create project**，进入画布

## 第五步：暴露公开地址

1. 选中 app 服务 → **Settings → Networking**
2. **Service ports** 填 `3000`
3. **Addresses** 下点 **Add public URL**，选端口 `3000`，确认

## 第六步：填环境变量

在 app 服务的 **Variables** 标签页添加以下变量。凡是密钥类，勾选 **Sensitive**：

| 变量 | 值 | Sensitive |
|---|---|---|
| `PORT` | `3000` | 否 |
| `APINATOR_APP_ID` | 你的 App ID | 否 |
| `APINATOR_KEY` | `app_` 开头的 Key | 否 |
| `APINATOR_SECRET` | Secret | **是** |
| `APINATOR_CLUSTER` | `us` | 否 |
| `SMTP_HOST` | `smtp.qq.com`（或你的邮箱服务商） | 否 |
| `SMTP_PORT` | `587` | 否 |
| `SMTP_USER` | 发信邮箱地址 | 否 |
| `SMTP_PASS` | 邮箱授权码 | **是** |
| `SMTP_FROM` | 发信邮箱地址 | 否 |
| `ADMIN_USERS` | 管理员用户名，逗号分隔 | 否 |

填完点 **Save changes**。

> 这些值在你本机的 `apinator-chat/.env` 里都有，直接照抄。`.env` 不会上传到 GitHub。

## 第七步：部署

1. 点 **Deploy** → 填个说明 → 确认
2. Suga 会 `npm install` → `npm start`，约 60–90 秒
3. 部署完成后打开第五步生成的公开 URL，出现登录页即成功

## 后续更新代码

本地改完代码后：

```bash
git add -A && git commit -m "update" && git push
```

再到 Suga 点 **Deploy**，新版本就上线了。

## 注意

- 账号、好友关系、处罚数据都在内存里，Suga 每次部署/重启会清空，用户需重新注册
- 私聊记录存在用户自己的浏览器 localStorage，不受服务重启影响
- 免费层只有 1 个项目，别占用在别的项目上
