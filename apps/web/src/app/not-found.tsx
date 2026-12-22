import Link from 'next/link';

import { Button } from '@/components/ui/button';

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-3xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-muted-foreground">
        Error 404. The page you are looking for does not exist or has been moved.
      </p>
      <Button size="lg" className="mt-2" asChild>
        <Link href="/">Back to home</Link>
      </Button>
    </main>
  );
}
