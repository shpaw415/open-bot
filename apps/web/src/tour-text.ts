// Strip formatting without changing literal examples such as cron wildcards.
export function tourText(text:string){
  return text.replace(/`([^`]+)`|\*\*([^*]+)\*\*/g,(_,code,strong)=>code??strong)
}
