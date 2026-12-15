// Setup and the dashboard can hand off directly even in storage-restricted tabs.
let pending: {account:string;choice:string}|undefined

export function offerAfterSetup(account:string,start:boolean){
  const choice=start?'start':'skip'
  pending={account,choice}
  try{sessionStorage.setItem(`tour-setup:${account}`,choice)}catch{}
}

export function takeSetupChoice(account:string){
  let choice=pending?.account===account?pending.choice:null
  pending=undefined
  try{
    choice??=sessionStorage.getItem(`tour-setup:${account}`)
    sessionStorage.removeItem(`tour-setup:${account}`)
  }catch{}
  return choice
}
