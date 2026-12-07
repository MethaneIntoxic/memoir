import { lazy, Suspense } from 'react'

// The page is a separate chunk: the main bundle gets only this small wrapper, never the measurement code.
const StorageCheckPage = lazy(() => import('./StorageCheckPage.tsx'))

export function StorageCheckEntry() {
  return (
    <Suspense fallback={null}>
      <StorageCheckPage />
    </Suspense>
  )
}
