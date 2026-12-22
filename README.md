# R2 file browser

A tiny Cloudflare Worker that lists the contents of an R2 bucket as a plain directory index and lets you download files. It is a single file (`worker.js`) with no dependencies and no build step.

- Folder navigation based on `/` in object keys
- Resumable downloads (HTTP Range)
- Private by default: only visitors authenticated by [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) see anything
- Shows the signed-in user's email in the header
- Uploaders you name can upload files, create folders and delete; everyone else only browses and downloads

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/crustovsky/r2-file-browser)

## Deploy

### With the Deploy to Cloudflare button

The button forks this repository into your GitHub or GitLab account, creates an R2 bucket (you can rename it on the setup screen), and deploys the Worker to a `*.workers.dev` address. Every push to the new repository redeploys it.

After it finishes, continue with [Turn on Cloudflare Access](#turn-on-cloudflare-access). Until you do, the Worker only shows a "This file browser is private" page.

### Manually

```sh
git clone https://github.com/crustovsky/r2-file-browser && cd r2-file-browser
npm install
npx wrangler login
npx wrangler r2 bucket create r2-file-browser   # or edit bucket_name in wrangler.toml
npm run deploy
```

## Turn on Cloudflare Access

The Worker refuses to list or serve files unless the request was authenticated by Cloudflare Access, so a fresh deploy never exposes your bucket.

1. In the dashboard go to **Workers & Pages** and select the Worker.
2. Open the **Access** tab and select **Protect this Worker behind Access**.
3. Change the scope to **All traffic**. The default is **Previews only**, which leaves the main address unprotected and you will keep seeing the "private" page.
4. Under **Authentication policy**, choose who may sign in: your Cloudflare account members, specific emails, or an email domain.
5. Select **Apply Access**.

This protects every address the Worker answers on: `workers.dev`, custom domains and routes. To protect every Worker in the account at once, use the **Protect all Workers** card on the **Workers & Pages** overview instead. An existing Zero Trust Access application on a custom domain's hostname works too.

**Custom domain:** add it in the Worker's **Domains** tab. If you only want the custom domain, set `workers_dev = false` in `wrangler.toml` so there is a single way in.

If you really want a public listing, set the `ALLOW_PUBLIC` variable to `true`. Anyone with the URL can then browse and download everything in the bucket.

## Getting files in

**From the file browser** (simplest): put your email in the `UPLOADERS` variable. You then get **Upload files**, **New folder** and **Delete** buttons, and can drop files onto the page. Files go into the folder you are looking at. Files over 95 MB are sent in parts, so the 100 MB Workers request limit does not apply; keep the page open until the upload finishes. For syncing whole folders, use one of the tools below.

Folders are just key prefixes: uploading `photos/2024/beach.jpg` makes `photos/` and `2024/` appear as folders. Any of the usual R2 tools work too:

**Dashboard** (easiest for a few files): **R2 object storage** → your bucket → **Upload**, then drag files in. **Create folder** makes an empty folder.

**Wrangler** (one file at a time, up to 315 MB):

```sh
npx wrangler r2 object put r2-file-browser/docs/manual.pdf --file ./manual.pdf --remote
npx wrangler r2 object delete r2-file-browser/docs/manual.pdf --remote
```

Without `--remote`, Wrangler writes to the local development bucket instead of the real one.

**rclone** (whole folders, large files, syncing): create an API token under **R2 object storage → Manage API tokens** with *Object Read & Write* on the bucket, then add this to `~/.config/rclone/rclone.conf`:

```ini
[r2]
type = s3
provider = Cloudflare
access_key_id = <Access Key ID>
secret_access_key = <Secret Access Key>
endpoint = https://<ACCOUNT_ID>.r2.cloudflarestorage.com
acl = private
```

```sh
rclone copy ./holiday-photos r2:r2-file-browser/photos/holiday   # upload a folder
rclone sync ./shared r2:r2-file-browser                           # mirror a folder (deletes extras in the bucket!)
rclone ls r2:r2-file-browser
```

Any other S3-compatible client (Cyberduck, the AWS CLI, S3 SDKs) works with the same endpoint and keys.

## Configuration

Variables in `wrangler.toml` (or the Worker's **Settings → Variables** in the dashboard):

| Variable       | Default   | Meaning                                                                 |
| -------------- | --------- | ----------------------------------------------------------------------- |
| `ALLOW_PUBLIC` | `false`   | `true` serves visitors without Cloudflare Access. Leave it off unless you mean it. |
| `UPLOADERS`    | (empty)   | Comma-separated emails or `@domain.com` entries that may upload, create folders and delete. Empty means read-only for everyone. |
| `SHOW_GITHUB_LINK` | `true` | `false` hides the link to this project on GitHub at the bottom of the listing. |

Who can *see* the files is decided by your Access policy; `UPLOADERS` only decides who can *change* them. A typical setup: your Access policy allows you plus a few collaborators, and `UPLOADERS` is just you.

The R2 bucket is bound as `BUCKET`; change `bucket_name` in `wrangler.toml` to point at an existing bucket.

## Local development

```sh
npm install
npm run dev
```

`wrangler dev` uses a local, empty simulated bucket; add test files with `npx wrangler r2 object put r2-file-browser/test.txt --file ./test.txt` (no `--remote`). The `[access.dev]` block in `wrangler.toml` simulates a signed-in Access user; remove it to see what an unauthenticated visitor gets. To see the upload controls locally, create a `.dev.vars` file containing `UPLOADERS=dev@example.com`.

## Limits

- Folders with more than 10,000 entries show only the first 10,000.
- Files are always served as downloads (`Content-Disposition: attachment`), never rendered in the browser.
- Browser uploads are limited to about 900 GB per file (10,000 parts of up to 95 MB) and cannot be resumed after closing the page.

## License

[MIT](LICENSE)
