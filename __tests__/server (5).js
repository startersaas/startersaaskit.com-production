// production/server.js
const express = require('express');
const https = require('https');
const http = require('http');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { execFile } = require('child_process');
const WebSocket = require('ws');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();

// Parse ALLOWED_DOMAINS environment variable as an array
const allowedDomains = process.env.ALLOWED_DOMAINS ? process.env.ALLOWED_DOMAINS.split(',') : [];

// Middleware to parse JSON request bodies
app.use(express.json());

// Helper function to get SSL options based on hostname
const getSSLOptions = (hostname) => {
  const sslPrefix = process.env.SSL_PREFIX || '/etc/letsencrypt/live/';
  
  try {
    return {
      key: fs.readFileSync(path.join(sslPrefix, hostname, 'privkey.pem')),
      cert: fs.readFileSync(path.join(sslPrefix, hostname, 'fullchain.pem')),
    };
  } catch (error) {
    // Fallback to default certificates if domain-specific ones aren't found
    console.warn(`Could not load SSL certificates for ${hostname}, using defaults`);
    return {
      key: fs.readFileSync(process.env.SSL_KEY_FILE),
      cert: fs.readFileSync(process.env.SSL_CRT_FILE),
    };
  }
};

// Redirect HTTP to HTTPS
app.use((req, res, next) => {
  if (!req.secure && req.headers['x-forwarded-proto'] !== 'https') {
    return res.redirect(`https://${req.headers.host}${req.url}`);
  }
  next();
});

// Middleware to inject our custom WebSocket client code
app.use((req, res, next) => {
  const originalSend = res.send;
  
  res.send = function(body) {
    // Only inject into HTML responses
    if (typeof body === 'string' && body.includes('</body>')) {
      // WebSocket client script to inject
      const wsClientScript = `
      <script>
        // Establish WebSocket connection
        const serverSocket = new WebSocket('wss://' + window.location.host + '/ws');
        
        // Set up the global server call function
        window.__serverCall = function(methodName, ...args) {
          return new Promise((resolve, reject) => {
            const requestId = Date.now().toString() + Math.random().toString().slice(2);
            
            // Send the request
            serverSocket.send(JSON.stringify({
              requestId: requestId,
              methodName: methodName,
              args: args
            }));
            
            // Set up listener for this specific request
            const messageHandler = function(event) {
              const response = JSON.parse(event.data);
              
              // If this is the response to our request
              if (response.requestId === requestId) {
                // Remove this listener
                serverSocket.removeEventListener('message', messageHandler);
                
                if (response.error) {
                  reject(new Error(response.error));
                } else {
                  resolve(response.result);
                }
              }
            };
            
            serverSocket.addEventListener('message', messageHandler);
          });
        };
      </script>
      `;
      
      // Inject just before closing body tag
      body = body.replace('</body>', wsClientScript + '</body>');
    }
    
    return originalSend.call(this, body);
  };
  
  next();
});

// All existing middleware and routes...

const forwardRequest = (req, res) => {
  // Existing code...
};

// Handle /api/* route forwarding
app.use('/api/v1/*', (req, res) => {
  forwardRequest(req, res);
});

const executePhpDirectly = (phpFilePath, domainPath, req, res) => {
  // Existing code...
};

// Special middleware to handle .xyz domains - this comes before static file handling
app.use((req, res, next) => {
  // Existing code...
});

// Handle static files for non-xyz domains
app.use((req, res, next) => {
  // Existing code...
});

// Catch-all route handler
app.get('*', (req, res) => {
  // Existing code...
});

// Create HTTPS server with SNI support for multiple domains
const server = https.createServer({ 
  SNICallback: (hostname, cb) => {
    const secureContext = tls.createSecureContext(getSSLOptions(hostname));
    if (cb) {
      cb(null, secureContext);
    } else {
      return secureContext;
    }
  }
}, app);

// Add WebSocket server
const wss = new WebSocket.Server({ server });

// Handle WebSocket connections
wss.on('connection', (ws) => {
  console.log('New WebSocket connection established');
  
  ws.on('message', async (message) => {
    try {
      const request = JSON.parse(message);
      const { requestId, methodName, args = [] } = request;
      
      console.log(`WebSocket request: ${methodName}`);
      
      // Look for the server-side method in the src/scripts directory
      const methodPath = path.join(process.cwd(), 'src', 'scripts', `${methodName}.js`);
      
      if (!fs.existsSync(methodPath)) {
        ws.send(JSON.stringify({
          requestId,
          error: `Method file not found: ${methodName}.js`
        }));
        return;
      }
      
      // Clear require cache to ensure we get the latest version
      delete require.cache[require.resolve(methodPath)];
      
      // Load the method
      const method = require(methodPath);
      
      if (typeof method !== 'function') {
        ws.send(JSON.stringify({
          requestId,
          error: `Invalid method in ${methodName}.js: expected a function`
        }));
        return;
      }
      
      // Execute the method
      try {
        const result = await method(...args);
        
        // Send back the result
        ws.send(JSON.stringify({
          requestId,
          result
        }));
      } catch (error) {
        console.error(`Error executing ${methodName}:`, error);
        ws.send(JSON.stringify({
          requestId,
          error: error.message
        }));
      }
    } catch (error) {
      console.error('WebSocket message parsing error:', error);
      ws.send(JSON.stringify({
        error: 'Invalid message format'
      }));
    }
  });
});

server.listen(443, '0.0.0.0', () => {
  console.log(`Server running on https://0.0.0.0:443`);
});

// Also create a HTTP server that redirects to HTTPS
http.createServer((req, res) => {
  res.writeHead(301, { Location: `https://${req.headers.host}${req.url}` });
  res.end();
}).listen(80, '0.0.0.0', () => {
  console.log('HTTP to HTTPS redirect server running on port 80');
});