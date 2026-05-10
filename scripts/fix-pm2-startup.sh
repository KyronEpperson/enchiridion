#!/bin/bash
set -e

echo "==> Removing wrong pm2-root service..."
sudo systemctl disable pm2-root 2>/dev/null || true
sudo rm -f /etc/systemd/system/pm2-root.service
sudo rm -f /etc/systemd/system/multi-user.target.wants/pm2-root.service
sudo systemctl daemon-reload

echo "==> Writing correct pm2-kii service..."
sudo tee /etc/systemd/system/pm2-kii.service > /dev/null << 'EOF'
[Unit]
Description=PM2 process manager
Documentation=https://pm2.keymetrics.io/
After=network.target

[Service]
Type=forking
User=kii
LimitNOFILE=infinity
LimitNPROC=infinity
LimitCORE=infinity
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=PM2_HOME=/home/kii/.pm2
PIDFile=/home/kii/.pm2/pm2.pid
Restart=on-failure

ExecStart=/usr/local/lib/node_modules/pm2/bin/pm2 resurrect
ExecReload=/usr/local/lib/node_modules/pm2/bin/pm2 reload all
ExecStop=/usr/local/lib/node_modules/pm2/bin/pm2 kill

[Install]
WantedBy=multi-user.target
EOF

echo "==> Enabling pm2-kii..."
sudo systemctl daemon-reload
sudo systemctl enable pm2-kii

echo ""
echo "==> Done. Verifying:"
systemctl status pm2-kii --no-pager | head -10
