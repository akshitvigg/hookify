let str = "/t/akira?x=1";

if (str.startsWith("/t/")) {
  str = str.slice(3);
  let name = "";
  let rest = "";

  if (str.includes("/") && str.includes("?")) {
    let end = str.indexOf("/");
    name = str.slice(0, end);
    rest = str.slice(end);
  } else if (str.includes("/") && !str.includes("?")) {
    let end = str.indexOf("/");
    name = str.slice(0, end);
    rest = str.slice(end);
  } else if (str.includes("?") && !str.includes("/")) {
    let end = str.indexOf("?");
    name = str.slice(0, end);
    rest = str.slice(end);
  }

  console.log(name, rest);
}
