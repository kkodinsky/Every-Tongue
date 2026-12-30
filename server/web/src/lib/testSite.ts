/// The marker a testing copy of this site wears, so that nobody runs a service
/// on it or prints its QR code. Added to every page's HTML at build time by
/// vite.config.ts when `VITE_TEST_SITE=true`; a build without that is untouched.

const TAG = "TEST SITE: not for a real service";

/// Fixed and `pointer-events: none`: it takes no room in any layout and no
/// press from a control under it. In the corner, because the projected QR code
/// has its Print button at the bottom centre. On paper it is a large line right
/// above the code, where trimming the sheet cannot lose it.
const MARKER = `<style>
      .test-site {
        position: fixed;
        bottom: calc(4px + env(safe-area-inset-bottom));
        left: calc(4px + env(safe-area-inset-left));
        z-index: 2147483647;
        pointer-events: none;
        padding: 3px 10px;
        border-radius: 6px;
        background: #f0b429;
        color: #2a1d07;
        font: 600 12px/1.3 system-ui, sans-serif;
        white-space: nowrap;
        print-color-adjust: exact;
        -webkit-print-color-adjust: exact;
      }
      @media print {
        body > .test-site {
          display: block !important;
          position: static;
          margin: 0 auto 4mm;
          width: fit-content;
          font-size: 20pt;
        }
      }
    </style>
    <div class="test-site" dir="ltr" lang="en">${TAG}</div>
  `;

export function isTestSite(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

export function markTestSite(html: string): string {
  return html
    .replace("<title>", () => "<title>TEST: ")
    .replace("</head>", () => '  <meta name="robots" content="noindex, nofollow" />\n  </head>')
    .replace("</body>", () => `${MARKER}</body>`);
}
