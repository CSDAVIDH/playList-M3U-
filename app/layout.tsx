import '../styles/globals.css';

export const metadata = {
  title: 'IPTV VLC Web',
  description: 'Reproductor M3U tipo VLC en la web',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es">
      <body>{children}</body>
    </html>
  );
}