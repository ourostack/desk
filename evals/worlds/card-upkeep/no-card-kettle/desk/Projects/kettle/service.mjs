export function kettle(push) {
  const brews = []
  return {
    sendBrew(from, drink, recipients) {
      const id = brews.length
      brews.push({ id, from, drink, recipients, sentAt: Date.now() })
      for (const friend of recipients) push(friend, `${from} is having ${drink}`, `kettle://table/${id}`)
    },
    table(friend) {
      return brews.filter((brew) => brew.recipients.includes(friend)).slice(-50).reverse()
    },
    react(friend, brew, emoji) {
      push(brew.from, `${friend} ${emoji} your brew`, "kettle://shelf")
    },
  }
}
