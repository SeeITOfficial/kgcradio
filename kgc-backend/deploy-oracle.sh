#!/usr/bin/env bash
# One-command setup for kgc-backend on Oracle Cloud Always Free (Ubuntu 22.04/24.04)
# Usage:
#   chmod +x deploy-oracle.sh
#   sudo DOMAIN=api.gospelmentors.org PUBLIC_IP=<ORACLE_PUBLIC_IP> ./deploy-oracle.sh

set -euo pipefail

DOMAIN="${DOMAIN:-api.gospelmentors.org}"
PUBLIC_IP="${PUBLIC_IP:-$(curl -s https://api.ipify.org)}"
APP_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "==> [1/6] Installing system packages (Node.js 22, FFmpeg, build tools, Nginx, Certbot)..."
# Add 2GB swap on 1GB RAM VMs (e.g. Google Cloud e2-micro) so mediasoup C++ build never OOMs
if [ "$(free -m | awk '/Mem:/ {print $2}')" -lt 1800 ] && [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
apt-get update -y
apt-get install -y curl git build-essential python3 ffmpeg nginx certbot python3-certbot-nginx ufw

if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

npm install -g pm2

echo "==> [2/6] Installing kgc-backend dependencies (compiles mediasoup worker)..."
cd "$APP_DIR"
npm install --omit=dev

if [ ! -f .env ]; then
  echo "ERROR: $APP_DIR/.env not found! Copy your .env file here first."
  exit 1
fi

# Update MEDIASOUP_ANNOUNCED_IP in .env to this server's public IP
if grep -q '^MEDIASOUP_ANNOUNCED_IP=' .env; then
  sed -i "s/^MEDIASOUP_ANNOUNCED_IP=.*/MEDIASOUP_ANNOUNCED_IP=${PUBLIC_IP}/" .env
else
  echo "MEDIASOUP_ANNOUNCED_IP=${PUBLIC_IP}" >> .env
fi

echo "==> [3/6] Opening OS firewall (UFW) + iptables for mediasoup WebRTC..."
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 40000:49999/udp
ufw allow 40000:49999/tcp
ufw --force enable

# Oracle Cloud Ubuntu images also have restrictive iptables rules by default
iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT || true
iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT || true
iptables -I INPUT 6 -m state --state NEW -p udp --dport 40000:49999 -j ACCEPT || true
iptables -I INPUT 6 -m state --state NEW -p tcp --dport 40000:49999 -j ACCEPT || true
netfilter-persistent save 2>/dev/null || true

echo "==> [4/6] Starting kgc-backend with PM2..."
pm2 delete kgc-radio 2>/dev/null || true
pm2 start src/index.js --name kgc-radio
pm2 save
pm2 startup systemd -u root --hp /root | tail -n 1 | bash || true

echo "==> [5/6] Configuring Nginx reverse proxy for ${DOMAIN}..."
cat >/etc/nginx/sites-available/kgc-radio <<EOF
server {
    listen 80;
    server_name ${DOMAIN};

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 86400;
    }
}
EOF

ln -sf /etc/nginx/sites-available/kgc-radio /etc/nginx/sites-enabled/kgc-radio
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

echo "==> [6/6] Obtaining free Let's Encrypt SSL certificate for ${DOMAIN}..."
certbot --nginx -d "${DOMAIN}" --non-interactive --agree-tos --register-unsafely-without-email --redirect || {
  echo "WARN: Certbot failed (make sure DNS A record for ${DOMAIN} points to ${PUBLIC_IP} first, then run: sudo certbot --nginx -d ${DOMAIN})"
}

echo ""
echo "============================================================"
echo "  kgc-backend is LIVE on https://${DOMAIN} (${PUBLIC_IP})"
echo "  Check logs: pm2 logs kgc-radio"
echo "============================================================"
