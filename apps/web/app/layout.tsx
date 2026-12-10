import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DocuChat — Chat with your documents',
  description: 'A private, source-grounded document question-answering workspace.',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
