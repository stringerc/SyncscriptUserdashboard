import * as React from "react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

type ConfirmOptions = {
  title?: string
  confirmLabel?: string
  cancelLabel?: string
  destructive?: boolean
}

type PendingConfirm = {
  message: React.ReactNode
  opts: ConfirmOptions
  resolve: (ok: boolean) => void
}

const queue: PendingConfirm[] = []
let notify: (() => void) | null = null

export function confirmDialog(
  message: React.ReactNode,
  opts: ConfirmOptions = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    queue.push({ message, opts, resolve })
    notify?.()
  })
}

export function ConfirmDialogProvider() {
  const [, bump] = React.useReducer((x: number) => x + 1, 0)
  React.useEffect(() => {
    notify = bump
    return () => {
      notify = null
    }
  }, [])

  const req = queue[0]

  const settle = React.useCallback((target: PendingConfirm, ok: boolean) => {
    if (queue[0] !== target) return
    queue.shift()
    target.resolve(ok)
    notify?.()
  }, [])

  return (
    <AlertDialog
      open={!!req}
      onOpenChange={(open) => {
        if (!open && req) settle(req, false)
      }}
    >
      {req ? (
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{req.opts.title ?? "Confirm"}</AlertDialogTitle>
            <AlertDialogDescription>{req.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => settle(req, false)}>
              {req.opts.cancelLabel ?? "Cancel"}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => settle(req, true)}
              className={req.opts.destructive ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : undefined}
            >
              {req.opts.confirmLabel ?? "Confirm"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      ) : null}
    </AlertDialog>
  )
}
