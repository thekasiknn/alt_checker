# Alt Text Checker

Checks pasted HTML, JSX, or JSON page-builder code, or a public page URL, for missing, empty, or useless alt text. It also flags image files larger than 250 KB (250 × 1024 bytes).

Code you paste stays in the browser. A page URL is fetched from the browser. If the site does not allow that, the request is retried through the public proxy at [proxy.cors.dev](https://proxy.cors.dev) (and, for page HTML only, [allorigins.hexlet.app](https://allorigins.hexlet.app)). Image file size uses the `Content-Length` header when the server sends it.

Live: https://thekasiknn.github.io/alt_checker/

```bash
node --test
```
