// production/server.js
const express = require('express');
const https = require('https');
const http = require('http');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { execFile } = require('child_process');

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

const forwardRequest = (req, res) => {
  const npxRoute = req.params[0];

  if (!npxRoute) {
    return res.status(400).json({ error: 'Bad Request: No dynamic route found' });
  }

  const parsedUrl = url.parse(req.url);
  const requestOptions = {
    hostname: 'localhost',
    port: 3000,
    path: `/api/v1/${npxRoute}${parsedUrl.search || ''}`, // Include query string
    method: req.method,
    headers: { ...req.headers },
  };

  let jsonPayload = null;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    jsonPayload = JSON.stringify(req.body);
    requestOptions.headers['Content-Type'] = 'application/json';
    requestOptions.headers['Content-Length'] = Buffer.byteLength(jsonPayload);
  }

  const proxyReq = http.request(requestOptions, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (error) => {
    console.error(`Error forwarding request: ${error.message}`);
    res.status(500).json({ error: 'Internal Server Error' });
  });

  if (jsonPayload) {
    proxyReq.write(jsonPayload);
  }

  proxyReq.end();
};

// Handle /api/* route forwarding
app.use('/api/v1/*', (req, res) => {
  forwardRequest(req, res);
});

// Function for direct PHP execution
const executePhpDirectly = (phpFilePath, domainPath, req, res) => {
  // Create environment variables that PHP might expect
  const env = {
    ...process.env,
    DOCUMENT_ROOT: domainPath,
    SCRIPT_FILENAME: phpFilePath,
    REQUEST_URI: req.url,
    QUERY_STRING: url.parse(req.url).query || '',
    REQUEST_METHOD: req.method,
    HTTP_HOST: req.headers.host,
    REMOTE_ADDR: req.ip,
    SERVER_NAME: req.headers.host.split(':')[0],
    // Additional variables that PHP might expect
    GATEWAY_INTERFACE: 'CGI/1.1',
    SERVER_PROTOCOL: 'HTTP/1.1',
    // Pass HTTP headers as environment variables
    ...Object.entries(req.headers).reduce((env, [key, value]) => {
      env[`HTTP_${key.toUpperCase().replace(/-/g, '_')}`] = value;
      return env;
    }, {})
  };
  
  execFile('php', [phpFilePath], { env }, (error, stdout, stderr) => {
    if (error) {
      console.error(`PHP execution error: ${error.message}`);
      return res.status(500).send(`PHP Execution Error: ${error.message}`);
    }
    
    if (stderr) {
      console.error(`PHP stderr output: ${stderr}`);
    }
    
    // Set Content-Type to HTML for proper rendering
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(stdout);
  });
};

// Special middleware to handle .xyz domains - this comes before static file handling
app.use((req, res, next) => {
  const host = req.headers.host.split(':')[0]; // Remove port if present
  
  // Check if domain ends with .xyz
  if (host.endsWith('.xyz')) {
    const domainPath = path.join('/var/www', host);
    
    // Make sure the domain directory exists
    if (!fs.existsSync(domainPath)) {
      return next(); // Skip to next middleware if domain directory doesn't exist
    }
    
    // Handle direct PHP file requests
    if (req.path.endsWith('.php')) {
      const phpFilePath = path.join(domainPath, req.path);
      
      if (fs.existsSync(phpFilePath)) {
        return executePhpDirectly(phpFilePath, domainPath, req, res);
      }
    }
    
    // Handle directory requests - always check for index.php first
    if (req.path === '/' || req.path.endsWith('/')) {
      const indexPath = path.join(domainPath, req.path, 'index.php');
      
      if (fs.existsSync(indexPath)) {
        return executePhpDirectly(indexPath, domainPath, req, res);
      }
    }
    
    // For root requests, check for index.php in domain root
    if (req.path === '/') {
      const rootIndexPath = path.join(domainPath, 'index.php');
      
      if (fs.existsSync(rootIndexPath)) {
        return executePhpDirectly(rootIndexPath, domainPath, req, res);
      }
    }
    
    // If no PHP file is found, serve static files from the domain directory
    return express.static(domainPath)(req, res, next);
  }
  
  // Not a .xyz domain, continue to next middleware
  next();
});

// Handle static files for non-xyz domains
app.use((req, res, next) => {
  const host = req.headers.host.split(':')[0]; // Remove port if present
  
  // Skip .xyz domains as they're handled by the previous middleware
  if (!host.endsWith('.xyz')) {
    const domainPath = path.join('/var/www', host);
    const buildPath = path.join(domainPath, 'build');
    
    if (fs.existsSync(buildPath)) {
      // Serve static files from domain-specific build directory
      return express.static(buildPath)(req, res, next);
    }
  }
  
  // Continue to next middleware
  next();
});

// Catch-all route handler
app.get('*', (req, res) => {
  const host = req.headers.host.split(':')[0]; // Remove port if present
  
  // Check if the domain has a directory
  const domainPath = path.join('/var/www', host);
  
  if (host.endsWith('.xyz')) {
    // For .xyz domains, we've already checked for PHP files and static files
    // If we reach here, we should check for index.html as a last resort
    const indexHtmlPath = path.join(domainPath, 'index.html');
    
    if (fs.existsSync(indexHtmlPath)) {
      return res.sendFile(indexHtmlPath);
    }
  } else {
    // For non-xyz domains, check for index.html in the build directory
    const buildPath = path.join(domainPath, 'build');
    
    if (fs.existsSync(buildPath)) {
      return res.sendFile(path.join(buildPath, 'index.html'));
    }
  }
  
  // No matching file found
  res.status(404).send('Not Found');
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