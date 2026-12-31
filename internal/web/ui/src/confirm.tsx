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
import { useAway } from "@/stage"

const NAMED = 3
export const namesOf = (names: string[]) =>
  names.length > NAMED
    ? `${names.slice(0, NAMED).join("、")} 等 ${names.length} 个`
    : names.join("、")

/** 删了找不回来的，先问一次 */
export function RemoveDialog({
  open,
  onOpenChange,
  title,
  names,
  actionId,
  onRemove,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  names: string[]
  actionId: string
  onRemove: () => void
}) {
  return (
    <AlertDialog open={open && !useAway()} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription data-user-content className="break-words">
            {namesOf(names)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-action-id={`${actionId}.cancel`}>
            取消
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            data-action-id={`${actionId}.confirm`}
            onClick={() => {
              onOpenChange(false)
              onRemove()
            }}
          >
            删除
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
