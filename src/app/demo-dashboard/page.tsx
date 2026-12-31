import { notFound } from 'next/navigation'
import { DemoDashboard } from './demo-dashboard'

export default function DemoDashboardPage() {
  if (process.env.NODE_ENV !== 'development') notFound()
  return <DemoDashboard />
}
