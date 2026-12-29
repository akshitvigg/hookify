let str = "/t/akira/about?x=1";

if (str.startsWith("/t/")) {
  str = str.slice(3);

  let start = str.indexOf("/");
  let end = str.indexOf("?");

  str = str.slice(start, end);

  console.log(str);
}
