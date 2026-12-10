#!/bin/bash
cd /home/novadev/server/Turbo

pm2 jlist > /tmp/pm2-turbo.json 2>/dev/null
if [ $? -eq 0 ]; then
    node -e "
    const data = JSON.parse(require('fs').readFileSync('/tmp/pm2-turbo.json', 'utf8'));
    const turbo = data.find(p => p.name === 'turbo');
    if (turbo) {
        const isOnline = turbo.pm2_env.status === 'online';
        const startTime = turbo.pm2_env.pm_uptime || 0;
        const uptimeMs = Date.now() - startTime;
        const uptimeSecs = uptimeMs / 1000;
        const uptimeHours = Math.floor(uptimeSecs / 3600);
        const uptimeMins = Math.floor((uptimeSecs % 3600) / 60);
        const uptime = uptimeHours > 0 ? \`\${uptimeHours}h \${uptimeMins}m\` : \`\${uptimeMins}m\`;
        const cpu = (turbo.monit.cpu || 0).toFixed(1) + '%';
        const memMb = ((turbo.monit.memory || 0) / 1024 / 1024).toFixed(1) + 'mb';
        const status = {
            online: isOnline,
            uptime: uptime,
            cpu: cpu,
            memory: memMb,
            updated: Date.now()
        };
        require('fs').writeFileSync('/var/www/sideloading/htdocs/bot/status.json', JSON.stringify(status));
    } else {
        require('fs').writeFileSync('/var/www/sideloading/htdocs/bot/status.json', JSON.stringify({
            online: false,
            uptime: '-',
            cpu: '-',
            memory: '-',
            updated: Date.now()
        }));
    }
    "
else
    echo '{"online":false,"uptime":"-","cpu":"-","memory":"-","updated":'$(date +%s)000'}' > /var/www/sideloading/htdocs/bot/status.json
fi
