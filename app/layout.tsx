import '../src/frontend/styles/globals.css';

export const metadata = {
  title: 'M3UA | TV en vivo',
  description: 'Disfruta tus canales de televisión en un solo lugar con M3UA.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es">
      <body>{children}</body>
    </html>
  );
}