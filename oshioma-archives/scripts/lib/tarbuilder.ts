// A tiny ustar writer used only to build simulated cPanel backups for tests and the demo.
// It deliberately allows unsafe entries (../, absolute paths, symlinks) so the safety
// checks can be exercised.
import zlib from "node:zlib";

export type TarItem =
  | { path: string; type?: "file"; content: string | Buffer; mode?: number }
  | { path: string; type: "dir"; mode?: number }
  | { path: string; type: "symlink"; target: string }
  | { path: string; type: "hardlink"; target: string }
  | { path: string; type: "fifo" };

function octal(n: number, len: number): string {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

function header(name: string, size: number, typeflag: string, mode: number, linkname = ""): Buffer {
  const h = Buffer.alloc(512, 0);
  let prefix = "";
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const idx = name.lastIndexOf("/", 154);
    prefix = name.slice(0, idx);
    base = name.slice(idx + 1);
  }
  h.write(base, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii");
  h.write(octal(0, 8), 116, 8, "ascii");
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(Math.floor(Date.UTC(2012, 5, 1) / 1000), 12), 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write(typeflag, 156, 1, "ascii");
  h.write(linkname, 157, 100, "utf8");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, 8, "ascii");
  return h;
}

export function buildTar(items: TarItem[]): Buffer {
  const parts: Buffer[] = [];
  for (const it of items) {
    const t = it.type ?? "file";
    if (t === "file") {
      const body = Buffer.isBuffer((it as { content: Buffer }).content)
        ? (it as { content: Buffer }).content
        : Buffer.from((it as { content: string }).content);
      parts.push(header(it.path, body.length, "0", (it as { mode?: number }).mode ?? 0o644));
      parts.push(body);
      const pad = (512 - (body.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    } else if (t === "dir") {
      parts.push(header(it.path.endsWith("/") ? it.path : it.path + "/", 0, "5", 0o755));
    } else if (t === "symlink") {
      parts.push(header(it.path, 0, "2", 0o777, (it as { target: string }).target));
    } else if (t === "hardlink") {
      parts.push(header(it.path, 0, "1", 0o644, (it as { target: string }).target));
    } else if (t === "fifo") {
      parts.push(header(it.path, 0, "6", 0o644));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function buildTarGz(items: TarItem[]): Buffer {
  return zlib.gzipSync(buildTar(items));
}

/** A realistic-looking cPanel full backup for `user`/`domain`. */
export function cpanelBackupItems(
  user: string,
  domain: string,
  opts: {
    kind?: "wordpress" | "static" | "joomla" | "flash" | "php" | "drupal" | "mailonly";
    year?: number;
    title?: string;
    withDb?: boolean;
    nestedHomedir?: boolean;
  } = {},
): TarItem[] {
  const root = `backup-6.1.2026_10-00-00_${user}`;
  const kind = opts.kind ?? "static";
  const year = opts.year ?? 2008;
  const title = opts.title ?? `${domain} — est. ${year}`;
  const html = `<!DOCTYPE html><html><head><title>${title}</title><meta name="description" content="The ${domain} website, first published in ${year}."><meta name="generator" content="${kind}"></head><body><h1>${title}</h1><img src="images/logo.png" alt="logo"><p>Archived site.</p></body></html>`;
  const site: TarItem[] = [];
  const pub = (p: string) => `${root}/homedir/public_html/${p}`;
  if (kind === "wordpress") {
    site.push(
      { path: pub("index.php"), content: "<?php define('WP_USE_THEMES', true); require __DIR__ . '/wp-blog-header.php';" },
      { path: pub("wp-config.php"), content: "<?php define('DB_NAME','" + user + "_wp'); define('DB_PASSWORD','not-a-real-secret');" },
      { path: pub("wp-includes/version.php"), content: "<?php $wp_version = '3.2.1';" },
      { path: pub("wp-content/uploads/2011/05/photo.jpg"), content: Buffer.alloc(2048, 7) },
    );
  } else if (kind === "joomla") {
    site.push(
      { path: pub("index.php"), content: "<?php define('_JEXEC', 1);" },
      { path: pub("configuration.php"), content: "<?php class JConfig { public $password = 'not-real'; }" },
    );
  } else if (kind === "drupal") {
    site.push(
      { path: pub("index.php"), content: "<?php require_once 'includes/bootstrap.inc';" },
      { path: pub("includes/bootstrap.inc"), content: "<?php // drupal" },
      { path: pub("sites/default/settings.php"), content: "<?php $databases = array();" },
    );
  } else if (kind === "flash") {
    site.push(
      { path: pub("index.html"), content: html.replace("<p>", '<object data="intro.swf"></object><p>') },
      { path: pub("intro.swf"), content: Buffer.from("FWS\x08fake-flash-movie") },
    );
  } else if (kind === "php") {
    site.push({ path: pub("index.php"), content: `<?php echo "<title>${title}</title>"; ?>` }, { path: pub("inc/db.php"), content: "<?php // custom" });
  } else if (kind === "static") {
    site.push({ path: pub("index.html"), content: html }, { path: pub("about.html"), content: html.replace("<h1>", "<h1>About ") });
  }
  if (kind !== "mailonly") site.push({ path: pub("images/logo.png"), content: Buffer.from("\x89PNG\r\n\x1a\nfake") });

  const homedir: TarItem[] = [
    { path: `${root}/homedir`, type: "dir" },
    { path: `${root}/homedir/public_html`, type: "dir" },
    ...site,
    { path: `${root}/homedir/www`, type: "symlink", target: "public_html" },
    { path: `${root}/homedir/access-logs`, type: "symlink", target: `/usr/local/apache/domlogs/${user}` },
    { path: `${root}/homedir/etc/${domain}/passwd`, content: `info:x:1001:1001::/home/${user}/mail/${domain}/info:/home/${user}\nsales:x:1001:1001::/home/${user}/mail/${domain}/sales:/home/${user}\n` },
    { path: `${root}/homedir/etc/${domain}/shadow`, content: "info:$6$not-a-real-hash:19000::::::\n" },
    { path: `${root}/homedir/mail/${domain}/info/cur/1300000000.M1.host:2,S`, content: "From: someone@example.com\nSubject: hello\n\nprivate message" },
    { path: `${root}/homedir/mail/${domain}/info/new/1300000001.M2.host`, content: "From: a@example.com\nSubject: hi\n\nprivate" },
  ];

  const items: TarItem[] = [{ path: root, type: "dir" }];
  if (opts.nestedHomedir) {
    // Older format: homedir packed as its own tar inside the backup.
    const inner = homedir.map((it) => ({ ...it, path: it.path.replace(`${root}/homedir/`, "").replace(`${root}/homedir`, ".") })) as TarItem[];
    items.push({ path: `${root}/homedir.tar`, content: buildTar(inner.filter((i) => i.path !== ".")) });
  } else {
    items.push(...homedir);
  }
  items.push(
    { path: `${root}/version`, content: "pkgacct version: 10\narchive version: 4\n" },
    { path: `${root}/cp/${user}`, content: `USER=${user}\nDNS=${domain}\nPLAN=default\n` },
    { path: `${root}/userdata/main`, content: `---\naddon_domains: {}\nmain_domain: ${domain}\nparked_domains:\n  - ${domain.replace(/\.[a-z]+$/, ".net")}\nsub_domains:\n  - blog.${domain}\n` },
    {
      path: `${root}/dnszones/${domain}.db`,
      content: `$TTL 14400\n${domain}. 86400 IN SOA ns1.hostgator.com. root.example. ( 2012060101 3600 7200 1209600 86400 )\n${domain}. 86400 IN NS ns1.hostgator.com.\n${domain}. 86400 IN NS ns2.hostgator.com.\n${domain}. 14400 IN A 192.0.2.10\n${domain}. 14400 IN MX 0 ${domain}.\nmail 14400 IN CNAME ${domain}.\nwww 14400 IN CNAME ${domain}.\n`,
    },
    { path: `${root}/mysql.sql`, content: `GRANT USAGE ON *.* TO '${user}'@'localhost';` },
  );
  if (opts.withDb ?? ["wordpress", "joomla", "drupal", "php"].includes(kind)) {
    items.push({ path: `${root}/mysql/${user}_main.sql`, content: `-- MySQL dump\nCREATE TABLE posts (id int);\nINSERT INTO posts VALUES (1);\n` });
  }
  return items;
}
