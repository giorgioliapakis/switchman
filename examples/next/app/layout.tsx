export default function RootLayout({ children }: { children: React.ReactNode }) {
  const collector = process.env.SWITCHMAN_COLLECTOR || 'http://localhost:8787';
  const site = process.env.SWITCHMAN_SITE || 'next-demo';
  return (
    <html lang="en">
      <head>
        {/* Measurement + analytics adapters. The proxy already decided, so this can load async. */}
        <script async src={`${collector}/v1/s/${site}.js`} />
      </head>
      <body style={{ fontFamily: 'system-ui', maxWidth: 720, margin: '4rem auto' }}>{children}</body>
    </html>
  );
}
