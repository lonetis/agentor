import type { ModalProps } from '@nuxt/ui';

type DialogLabelContent = NonNullable<ModalProps['content']> & {
  'aria-labelledby': string;
  'aria-describedby': undefined;
};

/**
 * Names a UModal after the heading it renders in its own #content slot. Without
 * the title / description props Nuxt UI renders only empty, visually hidden
 * DialogTitle / DialogDescription elements, so Reka's default aria-labelledby /
 * aria-describedby would point at empty elements and leave the dialog unnamed.
 * (main.css hides that empty title from assistive tech.)
 *
 * Usage: `<UModal :content="content">` + `<h2 :id="titleId">`.
 */
export function useDialogLabel() {
  const titleId = useId();
  const content: DialogLabelContent = { 'aria-labelledby': titleId, 'aria-describedby': undefined };
  return { titleId, content };
}
