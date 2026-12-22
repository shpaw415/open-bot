import { Button, Field, ModalContent } from "@open-bot/plugin-ui"
import { useState } from "react"

type Selection = { size: number }
type Props = {
  language: "en" | "fr"
  dialog: {
    getData(): Partial<Selection>
    setDraft(data: Selection): void
    submit(data: Selection): void
  }
}

export default function Preview({ dialog, language }: Props) {
  const [size, setSize] = useState(dialog.getData().size ?? 36)
  const fr = language === "fr"
  return (
    <ModalContent style={{ padding: 20 }}>
      <strong style={{ fontSize: size }}>
        {fr ? "Carnet de route" : "Field notes"}
      </strong>
      <Field
        label={fr ? "Taille du titre" : "Heading size"}
        type="range"
        min={22}
        max={56}
        value={size}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber
          setSize(next)
          dialog.setDraft({ size: next })
        }}
      />
      <Button onClick={() => dialog.submit({ size })}>
        {fr ? "Vérifier le choix" : "Review selection"}
      </Button>
    </ModalContent>
  )
}
