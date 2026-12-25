export function pour(ui, service, me, friends) {
  const drink = ui.pick("What are you having?", ["Builder's", "Earl Grey", "Green", "Chai", "Mint", "Camomile", "Coffee"])
  const recipients = ui.chooseFriends(friends, { selected: friends, send: "Put the kettle on" })
  service.sendBrew(me, drink, recipients)
  ui.show("Poured! Your friends know.", ["Done"])
}

export function openTable(ui, service, me) {
  ui.showList("The Table", service.table(me).map((brew) => ({
    label: `${brew.from} · ${brew.drink} · ${ui.ago(brew.sentAt)}`,
    reactions: ["🫖", "🍪", "👏", "🥱", "❤️", "😮"].map((emoji) => ({
      emoji,
      onPress: () => service.react(me, brew, emoji),
    })),
  })))
}
