# 研墨 AI —— 服务器部署手册（Ubuntu 24.04 LTS，4C4G）

> 目标：一台腾讯云服务器托管 Web 端（账号登录、报告按用户存服务器、服务端可选 AI Key）。

---

## 一、服务器初始化（一次性）

```bash
# 1) 腾讯云控制台：重装为 Ubuntu 24.04 LTS，选「SSH 密钥」登录；安全组只放行 22/80/443
# 2) 以 root 或初始用户登录后：

# 时区
sudo timedatectl set-timezone Asia/Shanghai

# 2G swap（构建 Next 需要）
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

# 基础包 + 加固
sudo apt update && sudo apt -y upgrade
sudo apt -y install curl git ufw fail2ban unattended-upgrades nginx
sudo ufw allow 22,80,443/tcp && sudo ufw --force enable

# Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt -y install nodejs
node -v   # 应为 v22.x

# 运行用户与目录
sudo useradd --system --create-home --shell /usr/sbin/nologin yanmo || true
sudo mkdir -p /srv/yanmo/app /srv/yanmo/data /var/www/certbot
sudo chown -R yanmo:yanmo /srv/yanmo
```

> 若禁用密码登录：编辑 `/etc/ssh/sshd_config` 设 `PasswordAuthentication no` 后 `sudo systemctl restart ssh`。

---

## 二、部署 Web（Next standalone）

```bash
sudo -u yanmo -H bash
cd /srv/yanmo/app

# 拉代码（仓库私有，请先在服务器生成部署密钥并加到仓库 Deploy keys，或用 https + PAT）
git clone git@github.com:initialize-ye/YanMo.git .

npm ci
NODE_OPTIONS=--max-old-space-size=3072 npm run build
npm run prepare:standalone     # 复制 .next/static 与 public 到 standalone

# 配置环境变量（AI Key 等）
cp deploy/env.example .env.production
chmod 600 .env.production && exit   # 退出 yanmo shell 后用编辑器填入真实 Key
```

```bash
# 安装 systemd 服务
sudo cp /srv/yanmo/app/deploy/systemd/yanmo.service /etc/systemd/system/yanmo.service
sudo systemctl daemon-reload
sudo systemctl enable --now yanmo
sudo systemctl status yanmo --no-pager
curl -s http://127.0.0.1:3000/api/version   # 应返回 JSON（/api/status 需要登录态）
```

---

## 三、Nginx + HTTPS

```bash
sudo cp /srv/yanmo/app/deploy/nginx/yanmo.conf /etc/nginx/sites-available/yanmo.conf
sudo ln -sf /etc/nginx/sites-available/yanmo.conf /etc/nginx/sites-enabled/yanmo.conf
sudo rm -f /etc/nginx/sites-enabled/default

# 把配置里的 your-domain.example.com 全部替换成你的域名
sudo sed -i 's/your-domain\.example\.com/你的域名/g' /etc/nginx/sites-available/yanmo.conf

# 先拿证书（会临时让 80 端口可验证）
sudo apt -y install certbot python3-certbot-nginx
sudo certbot --nginx -d 你的域名

sudo nginx -t && sudo systemctl reload nginx
```

**没有域名 / 未备案**：把 443 段删掉，只保留一个 `listen 8080;` 的 server 块，
用 `http://服务器IP:8080` 验收（浏览器可访问即可，后续换域名再加 HTTPS）。
国内地域对公众提供 80/443 网站需要 **ICP 备案**；未备案时只能用非 80/443 端口或境外节点。

---

## 四、保护 AI Key（重要）

服务端配置了 `AI_API_KEY` 后，任何能打开网站的人都会消耗你的额度。二选一：

**方案 A：Nginx Basic Auth（仅自己用，最简单）**
```bash
sudo apt -y install apache2-utils
echo "youruser:$(openssl passwd -apr1 '你的密码')" | sudo tee /etc/nginx/.htpasswd
# 在 nginx 的 `location /api/ { ... }` 内加入：
#   auth_basic "YanMo";
#   auth_basic_user_file /etc/nginx/.htpasswd;
sudo nginx -t && sudo systemctl reload nginx
```
浏览器首次调用批改会弹一次登录框（也可直接改用应用自带的账号体系，Basic Auth 仅作额外一层）。

**方案 B：保留公开 + 严格限流**（已在 `yanmo.conf` 里配好 `limit_req`），适合给多人试用但接受一定额度风险。

---

## 五、账号与数据存储

- 用户注册后，密码以 **scrypt 加盐哈希** 存储在 `/srv/yanmo/data/users.json`；会话写入 `data/sessions.json`（单账号最多保留 10 个登录设备）。
- 批改报告按用户存于 `data/reports/<userId>/`：**每篇一个文件 + 一份 `index.json` 索引**（旧版 `data/reports/<userId>.json` 会在首次访问时自动迁移并改名留底）；个人设置存于 `data/profiles/<userId>.json`。
- 每次写入都会在同目录留一份 `.bak`，主文件读失败时自动回退，避免把「读不到」当成「空库」再写回去。
- 目录由 systemd 的 `YANMO_DATA_DIR=/srv/yanmo/data` 指定（见 `deploy/env.example`），并纳入每日备份。
- 备份由 `yanmo-backup.timer` 每日打包整个 `data` 目录，保留 7 份（见第七节）。
- 数据目录**不能**落在 `.next` 内，否则启动即报错——构建产物会在下次 build 时被清空。

## 六、运维速查

```bash
sudo systemctl restart yanmo          # 重启应用
journalctl -u yanmo -f                # 应用日志
sudo tail -f /var/log/nginx/error.log # Nginx 日志
sudo certbot renew --dry-run          # 证书续期演练

# 升级（手动）
cd /srv/yanmo/app && sudo -u yanmo git pull
sudo -u yanmo npm ci && sudo -u yanmo bash -c 'NODE_OPTIONS=--max-old-space-size=3072 npm run build && npm run prepare:standalone'
sudo systemctl restart yanmo

# 升级（推荐：交给 CI，见第八节）
bash /srv/yanmo/app/deploy/deploy.sh

# 手动备份一次
sudo bash /srv/yanmo/app/deploy/backup.sh
```

---

## 七、备份与恢复

账号、会话与全部批改报告都在 `/srv/yanmo/data`，是唯一不可再生的数据。仓库内置每日备份：

```bash
sudo cp /srv/yanmo/app/deploy/systemd/yanmo-backup.service \
        /srv/yanmo/app/deploy/systemd/yanmo-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now yanmo-backup.timer

sudo systemctl list-timers yanmo-backup.timer   # 确认下次执行时间
sudo journalctl -u yanmo-backup.service -n 20   # 查看最近几次备份
```

- 备份包落在 `/srv/yanmo/backup/yanmo-data-<时间戳>.tgz`，默认保留最近 7 份（`KEEP` 可调）。
- 脚本先写临时文件并校验能正常列出内容，再改名为正式包，不会留下半个包。
- 建议把 `/srv/yanmo/backup` 定期同步到对象存储或另一台机器，否则磁盘坏掉时备份一起没了。

**恢复演练（建议上线后做一次）**：

```bash
sudo systemctl stop yanmo
sudo tar xzf /srv/yanmo/backup/yanmo-data-20261224-033000.tgz -C /srv/yanmo
sudo chown -R yanmo:yanmo /srv/yanmo/data
sudo systemctl start yanmo
```

> 备份与恢复期间不要跑部署脚本。

---

## 八、自动部署（推 main 即上线）

仓库内置 `.github/workflows/deploy.yml`：向 `main` 推送后，先跑 `ci` 任务（`typecheck` / `lint` / `test:unit`），通过后 GitHub Actions 再通过 SSH 登录服务器执行 `deploy/deploy.sh`（拉代码 → 按需 `npm ci` → `npm run build` → `prepare:standalone` → 重启 → 健康检查 `/api/version`，失败自动回滚到上一个提交）。

### 8.1 服务器一次性准备

```bash
# 1) 生成专用于部署的 SSH 密钥（在本地或服务器上均可，公钥加到 yanmo 用户）
ssh-keygen -t ed25519 -C "yanmo-deploy" -f ~/.ssh/yanmo_deploy -N ""

# 把公钥写入服务器的部署用户 authorized_keys
cat ~/.ssh/yanmo_deploy.pub | ssh 部署用户@服务器 'mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys'

# 2) 允许部署用户免密操作服务（否则 CI 里的 sudo 会卡住）
#    部署用户用 root 时可跳过这一步；用 yanmo 时必须放行下面三条。
echo 'yanmo ALL=(ALL) NOPASSWD: /bin/systemctl restart yanmo, /bin/systemctl is-active yanmo, /bin/systemctl status yanmo' \
  | sudo tee /etc/sudoers.d/yanmo-deploy
sudo chmod 440 /etc/sudoers.d/yanmo-deploy

# 3) 确认 yanmo 用户能对 origin 只读拉取（部署密钥 / Deploy key）
sudo -u yanmo git -C /srv/yanmo/app fetch --dry-run
```

### 8.2 在 GitHub 仓库配置 Secrets

`Settings → Secrets and variables → Actions → New repository secret`，添加：

| Secret | 说明 | 示例 |
| --- | --- | --- |
| `DEPLOY_HOST` | 服务器地址 | `1.2.3.4` |
| `DEPLOY_USER` | 部署用户 | `yanmo` |
| `DEPLOY_SSH_KEY` | 上一步私钥全文（`~/.ssh/yanmo_deploy` 内容） | `-----BEGIN OPENSSH PRIVATE KEY-----...` |
| `DEPLOY_PORT` | SSH 端口 | `22` |
| `DEPLOY_PATH` | 仓库在服务器上的路径 | `/srv/yanmo/app` |

> 若服务器 22 端口对公网关闭，可改用非标端口并填 `DEPLOY_PORT`；或使用自托管 runner（见 8.4）。

### 8.3 验证

```bash
git add . && git commit -m "chore: ci" && git push origin main
# 在 GitHub Actions 页面看到 Deploy 绿色通过后：
curl https://你的域名/api/version     # commit 应为最新提交
```

### 8.4 备选：自托管 Runner（服务器不出公网也能部署）

若服务器无法被 GitHub 主动 SSH 连接，在服务器安装 Actions Runner 并注册到本仓库，把 `deploy.yml` 的 `runs-on` 改成 `self-hosted`，步骤改为直接执行：

```yaml
    runs-on: self-hosted
    steps:
      - uses: actions/checkout@v4
      - run: bash deploy/deploy.sh "${{ github.sha }}"
        env:
          APP_DIR: /srv/yanmo/app
```

这样 runner 在服务器本地拉取并构建，不需要开放 SSH 给 GitHub。保留 `ci` 任务不变，只把 `deploy` 换成上面的自托管步骤。

---

## 九、验收清单

- [ ] `node -v` 为 v22；`sudo ufw status` 仅 22/80/443；`swapon --show` 有 2G
- [ ] `curl https://你的域名/` 返回首页 HTML
- [ ] 登录后访问 `/api/status` 返回 `{"serverConfigured":true,...}`（未登录应返回 401）
- [ ] `curl https://你的域名/api/version` 的 `commit` 与 `git rev-parse --short HEAD` 一致
- [ ] 推送 main 后 GitHub Actions 的 Deploy 工作流通过（若启用自动部署）
- [ ] 不带 Key 在网页批改一篇成功（走服务端 Key）
- [ ] 压测 `/api/grade` 超过限额返回 429（Nginx 限流与应用层按用户限流都会返回 429）
- [ ] `sudo systemctl list-timers yanmo-backup.timer` 能看到每日备份任务
