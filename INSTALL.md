npm install -g \
  pm2
pm2 -v
pm2 start npm \
  --name development \
  -- run start
pm2 start node \
  --name frontend \
  -- server.js
pm2 start node \
  --name backend \
  -- index.js
pm2 start node \
  --name ws \
  -- ws.js
pm2 start php \
  --name phpmyadmin \
  -- -S 0.0.0.0:8080 -t /usr/share/phpmyadmin


