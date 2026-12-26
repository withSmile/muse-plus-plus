// 监听 Muse++ 本地桥接队列，收到总指挥请求后输出 JSON 并退出以唤醒助手
const fs = require('fs');
const path = require('path');

const root = process.env.MUSEPP_BRIDGE_DIR || path.join(__dirname, '..', '.bridge');
const pendingDir = path.join(root, 'pending');
const responsesDir = path.join(root, 'responses');
const onlineFile = path.join(root, 'agent-online.json');

fs.mkdirSync(pendingDir, { recursive: true });
fs.mkdirSync(responsesDir, { recursive: true });

function heartbeat() {
  try {
    fs.writeFileSync(onlineFile, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
  } catch {}
}

heartbeat();
const hbTimer = setInterval(heartbeat, 5000);

function scan() {
  let files = [];
  try {
    files = fs.readdirSync(pendingDir)
      .filter(f => f.endsWith('.json') && !f.endsWith('.tmp'))
      .sort();
  } catch {
    return;
  }

  for (const name of files) {
    const resFile = path.join(responsesDir, name);
    if (fs.existsSync(resFile)) continue;
    const reqFile = path.join(pendingDir, name);
    try {
      const content = fs.readFileSync(reqFile, 'utf8');
      const data = JSON.parse(content);
      clearInterval(hbTimer);
      clearInterval(scanTimer);
      process.stdout.write(JSON.stringify(data) + '\n');
      process.exit(0);
    } catch {
      // 文件可能尚未写入完成，等待下一轮扫描
    }
  }
}

const scanTimer = setInterval(scan, 300);
scan();
