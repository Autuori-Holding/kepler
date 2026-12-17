# Kepler landing page

A static page with animated ASCII art from [ascii.rest](https://ascii.rest) (MIT), bundled into the
page: it makes no request to a third party at run time. The copy comes from the project README.

```bash
cd landing && npm install && npm run build   # writes site/
```

`site/` holds `index.html` and `landing/` with content-hashed assets. Serve it at the root of the host
and the web client (built with `vite build --base=/app/`) under `/app/`:

```nginx
location ^~ /app/assets/ { expires 1y; try_files $uri =404; }
location ^~ /app/        { expires -1; try_files $uri $uri/ /app/index.html; }
location ^~ /landing/    { expires 1h; try_files $uri =404; }
location = /             { expires -1; try_files /index.html =404; }
```

Only the landing is indexable. The app and the API send `X-Robots-Tag: noindex, nofollow`, chosen per path
with a `map` (an `add_header` inside a `location` would drop the server-level security headers):

```nginx
map $request_uri $kepler_robots {
    default "noindex, nofollow";
    "~^/(\?.*)?$" "";
    "~^/landing/" "";
    "/robots.txt" "";
    "/sitemap.xml" "";
}
# in the server block: add_header X-Robots-Tag $kepler_robots always;
```

The content security policy of the web client (`script-src 'self'; style-src 'self'`) is enough: the
page has no inline script or style. The client routes with the URL hash, so `/#/projects` links from
before the move are redirected to `/app/#/projects`.
