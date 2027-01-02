export function walkActions(member, walk) {
  return {
    "Tuck away": () => member.pocket.add(walk.id),
    "Join walk": () => walk.roster.add(member.id),
  };
}

export function myPocket(member, walks) {
  return { title: "My pocket", walks: walks.filter(walk => member.pocket.has(walk.id)) };
}
